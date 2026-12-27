import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs, { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SteamrollerController, TrackRunner } from '../scripts/spine.mjs';
import { main } from '../scripts/ntg-vnext.mjs';
import { LedgerKernel, computeDeliveredTreeDigest, StaleVerdictError } from '../src/core/ledger-kernel.mjs';
import { LightweightLog, computeDiffDigest } from '../src/core/lightweight-log.mjs';
import { bobcatAccess, getRoleAuthority } from '../src/core/model-router.mjs';

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'ntg-l-gate-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const file = join(cwd, 'doc.txt');
  writeFileSync(file, 'original');
  const log = new LightweightLog(join(cwd, 'runs.jsonl'));
  const input = { runId: 'one', task: 'Update doc.txt', boundedScope: ['doc.txt'],
    acceptanceCriteria: ['doc matches'], planVersion: 'v1' };
  const run = (options, deps) => new TrackRunner({ cwd, lightweightLog: log, ...deps })
    .runTrackL({ ...input, ...options });
  return { cwd, file, log, run };
}

function planless(t, worker, duringHalo = () => {}) {
  const { cwd, file } = fixture(t);
  const calls = [];
  const log = new LightweightLog(join(cwd, 'lightweight-runs.jsonl'));
  const run = () => main(['run', '--ledger', join(cwd, 'ledger.json'), '--track', 'L',
    '--task', 'Implement a function in doc.txt', '--piledriver', 'never'], {
    runnerOptions: { coverageCwd: cwd },
    invokeRole(role, packet) {
      calls.push(role);
      const req = JSON.parse(packet.task.slice(packet.task.indexOf('\n') + 1));
      if (role === 'strix-halo') duringHalo(file);
      const result = role === 'bobcat' ? worker :
        { ...req, verdict: 'ACCEPT', evidence_basis: ['inspected doc.txt'] };
      return { ok: true, response: JSON.stringify(result) };
    },
  });
  return { cwd, calls, log, run };
}

const ready = { status: 'READY', changes_made: ['doc.txt'], verification_evidence: ['checked'] };

for (const [label, before, after] of [
  ['Latin-1', '63616666e9', '63616666e8'],
  ['binary', '0001f9', '0001f8'],
]) {
  test(`planless ${label} byte drift during Halo invalidates review`, async t => {
    const { run, cwd, log } = planless(t, ready, file => writeFileSync(file, Buffer.from(after, 'hex')));
    writeFileSync(join(cwd, 'doc.txt'), Buffer.from(before, 'hex'));
    await assert.rejects(run(), /STALE/);
    assert.ok(!log.readAll().some(row => row.assurance_badge));
  });
}

test('planless unchanged non-UTF-8 file completes', async t => {
  const { run, cwd } = planless(t, ready);
  writeFileSync(join(cwd, 'doc.txt'), Buffer.from([0, 1, 0xf9]));
  assert.equal((await run()).out.assurance_badge, 'HALO_LIGHTWEIGHT');
});

for (const initial of [true, false]) {
  test(`planless read failure ${initial ? 'before' : 'after'} Halo refuses completion`, async t => {
    let fail = initial;
    const { run, cwd, log, calls } = planless(t, ready, () => { fail = true; });
    const read = fs.readFileSync;
    const mock = t.mock.method(fs, 'readFileSync', (path, ...args) => {
      if (fail && path === join(cwd, 'doc.txt')) throw new Error('unreadable');
      return read(path, ...args);
    });
    syncBuiltinESMExports();
    try {
      if (initial) {
        const { code, out } = await run();
        assert.equal(code, 2);
        assert.equal(log.getByRunId(out.run_id).status, 'BLOCKED');
        assert.deepEqual(calls, ['bobcat']);
      } else {
        await assert.rejects(run(), /STALE/);
        assert.deepEqual(calls, ['bobcat', 'strix-halo']);
      }
      assert.ok(!log.readAll().some(row => row.assurance_badge));
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

async function retryEscalation(t, sameScope = false) {
  const { cwd, run } = fixture(t);
  writeFileSync(join(cwd, 'added.txt'), 'second file');
  const ledgerPath = join(cwd, 'ledger.json');
  const scope = ['doc.txt', 'added.txt'];
  const calls = [];
  let zen;
  const attempt = changes_made => run({
    highRiskEscalation: true, piledriverMode: 'never', boundedScope: [],
    workerResult: { ...ready, changes_made },
  }, {
    ledgerPath,
    invokeHalo(req) {
      calls.push('halo');
      return { ...req, verdict: 'ACCEPT', evidence_basis: ['inspected files'] };
    },
    invokeZen(req) {
      calls.push('zen');
      if (calls.length === 2) throw new Error('interrupted');
      zen = req;
      return { milestone_id: req.milestone_id, result_ref: req.result_ref, plan_version: req.plan_version,
        verdict: 'GO', verification_evidence: [{ classification: 'OBSERVED', criterion: 'doc matches', result: 'checked' }] };
    },
  });
  await assert.rejects(attempt(sameScope ? scope : ['doc.txt']), /interrupted/);
  const reload = () => LedgerKernel.load(ledgerPath);
  assert.deepEqual(reload().completed_milestones, []);
  // fixture.run creates a fresh runner, loading the serialized ledger from disk.
  const result = await attempt(scope);
  assert.equal(result.assurance_badge, 'ZEN_DURABLE');
  assert.deepEqual(calls, ['halo', 'zen', 'halo', 'zen']);
  assert.equal(reload().declareGlobalCompletion({ cwd }).completed, true);
  return { cwd, scope, zen, reload };
}

test('escalation retry binds added path across Halo, Zen, candidate and stored milestone', async t => {
  const { cwd, scope, zen, reload } = await retryEscalation(t);
  const ledger = reload();
  const digest = computeDeliveredTreeDigest(scope, { cwd });
  assert.deepEqual(zen.bounded_scope, scope);
  assert.deepEqual(ledger.milestones[0].bounded_scope, scope);
  assert.equal(zen.halo_review.reviewed_diff_digest, computeDiffDigest(scope, { cwd }));
  assert.equal(zen.delivered_tree_digest, digest);
  assert.equal(zen.candidate.delivered_tree_digest, digest);
  assert.equal(ledger.verification.one.delivered_tree_digest, digest);
  assert.equal(ledger.evidence.one.candidates.length, 2);
});

for (const [path, sameScope] of [['added.txt', false], ['doc.txt', false], ['added.txt', true]]) {
  test(`escalation retry ${sameScope ? 'same' : 'expanded'} scope detects ${path} drift after reload`, async t => {
    const { cwd, reload } = await retryEscalation(t, sameScope);
    writeFileSync(join(cwd, path), 'later change');
    assert.throws(() => reload().declareGlobalCompletion({ cwd }), StaleVerdictError);
  });
}

function escalation(t) {
  const { cwd, run } = fixture(t);
  writeFileSync(join(cwd, 'other.txt'), 'second file');
  const ledgerPath = join(cwd, 'ledger.json');
  const attempt = (options, { interrupt = false, zen = {} } = {}) => run({
    highRiskEscalation: true, piledriverMode: 'never', workerResult: ready, ...options,
  }, {
    ledgerPath,
    invokeHalo: req => ({ ...req, verdict: 'ACCEPT', evidence_basis: ['inspected files'] }),
    invokeZen(req) {
      if (interrupt) throw new Error('interrupted');
      return { milestone_id: req.milestone_id, result_ref: req.result_ref, plan_version: req.plan_version,
        verdict: 'GO', verification_evidence: [{ classification: 'OBSERVED', criterion: 'doc matches', result: 'checked' }], ...zen };
    },
  });
  return { cwd, attempt, reload: () => LedgerKernel.load(ledgerPath) };
}

const other = { ...ready, changes_made: ['other.txt'] };

for (const [label, first, retry] of [
  ['planless retry of an explicit scope', {}, { boundedScope: [], workerResult: other }],
  ['explicit retry with another scope', {}, { boundedScope: ['other.txt'], workerResult: other }],
  ['different task on a planless run', { boundedScope: [] }, { boundedScope: [], task: 'Different task' }],
]) {
  test(`escalation refuses ${label}`, async t => {
    const { attempt, reload } = escalation(t);
    await assert.rejects(attempt(first, { interrupt: true }), /interrupted/);
    const [before] = reload().milestones;
    await assert.rejects(attempt(retry), /different (scope|task)/);
    const ledger = reload();
    assert.deepEqual(ledger.milestones, [before]);
    assert.deepEqual(ledger.completed_milestones, []);
  });
}

test('escalation retries an explicit scope unchanged', async t => {
  const { attempt, reload } = escalation(t);
  await assert.rejects(attempt({}, { interrupt: true }), /interrupted/);
  assert.equal((await attempt({})).assurance_badge, 'ZEN_DURABLE');
  assert.deepEqual(reload().milestones[0].bounded_scope, ['doc.txt']);
});

for (const flag of [{ is_stale: true }, { ok: false, error: 'not finished' }]) {
  test(`escalation refuses Zen GO marked ${JSON.stringify(flag)}`, async t => {
    const { attempt, reload } = escalation(t);
    await assert.rejects(attempt({}, { zen: flag }), /marked (STALE|failed)/);
    const ledger = reload();
    assert.deepEqual(ledger.completed_milestones, []);
    assert.equal(ledger.verification.one, undefined);
  });
}

test('supplied failed Halo ACCEPT cannot complete', async t => {
  const { log, run } = fixture(t);
  let accepted;
  await run({ workerResult: ready }, { invokeHalo: req => (accepted = { ...req, verdict: 'ACCEPT' }) });
  await assert.rejects(run({ workerResult: ready,
    haloReview: { ...accepted, ok: false, error: 'review failed' } }), /marked failed/);
  assert.equal(log.readAll().filter(row => row.status === 'COMPLETED').length, 1);
});

for (const highRiskEscalation of [false, true]) {
  for (const [label, changes_made, boundedScope = ['doc.txt']] of [
    ['another file', ['other.txt']],
    ['a mixed list', ['doc.txt', 'other.txt']],
    ['a path object', [{ path: 'other.txt', summary: 'fixed' }]],
    ['an extensionless file', ['Makefile']],
    ['a traversal', ['src/../other.txt'], ['src']],
    ['a file the snapshot ignores', ['src/node_modules/x.js'], ['src']],
    ['a file outside a missing plan path', ['other.txt'], ['missing.txt']],
  ]) {
    test(`planned ${highRiskEscalation ? 'escalation' : 'run'} stops before review on ${label}`, async t => {
      const { cwd, log, run } = fixture(t);
      for (const file of ['other.txt', 'Makefile', 'src/node_modules/x.js']) {
        fs.mkdirSync(join(cwd, file, '..'), { recursive: true });
        writeFileSync(join(cwd, file), 'delivered');
      }
      const result = await run({ highRiskEscalation, boundedScope, piledriverMode: 'never',
        workerResult: { ...ready, changes_made } }, {
        ledgerPath: join(cwd, 'ledger.json'),
        invokeHalo: () => assert.fail('Halo must not run'),
        invokeZen: () => assert.fail('Zen must not run'),
      });
      assert.equal(result.verified, false);
      assert.deepEqual(log.readAll().map(row => row.status), ['PLANNING_SKIPPED', 'BLOCKED']);
    });
  }
}

for (const changes_made of [['src/new.js'], ['./src/new.js'], ['src/deleted.js'], [{ path: 'src/new.js' }]]) {
  test(`planned directory scope accepts ${JSON.stringify(changes_made)}`, async t => {
    const { cwd, run } = fixture(t);
    fs.mkdirSync(join(cwd, 'src'));
    writeFileSync(join(cwd, 'src/new.js'), 'delivered');
    const result = await run({ boundedScope: ['src/'], piledriverMode: 'never', workerResult: { ...ready, changes_made } },
      { invokeHalo: req => ({ ...req, verdict: 'ACCEPT' }) });
    assert.equal(result.assurance_badge, 'HALO_LIGHTWEIGHT');
  });
}

function nativeRun(t, worker, revise = false) {
  const { cwd } = fixture(t);
  const events = [];
  const agyPath = join(cwd, 'fake-agy.mjs');
  writeFileSync(agyPath, `#!/usr/bin/env node
let packet = ${JSON.stringify(worker)};
if (process.env.NTG_ACTIVE_ROLE === 'strix-halo') {
  const request = JSON.parse(process.argv.at(-1).split('\\n').at(-1));
  packet = { ...request, verdict: 'ACCEPT', evidence_basis: ['checked doc.txt'] };
  if (${revise}) packet = { ...packet, verdict: 'REVISE', response: JSON.stringify(packet) };
}
console.log(JSON.stringify({ status: 'SUCCESS', response: JSON.stringify(packet) }));
`, { mode: 0o755 });
  const run = () => main(['run', '--ledger', join(cwd, 'ledger.json'), '--track', 'L',
    '--task', 'Implement a function in doc.txt', '--piledriver', 'never'], {
    eventLog: { append: event => events.push(event) },
    runnerOptions: { agyPath, coverageCwd: cwd, cwd, installedModels: [
      { slug: 'gemini-4-hydrogen-medium', description: 'Gemini 4 Hydrogen (Medium)' },
      { slug: 'gemini-4-neon-medium', description: 'Gemini 4 Neon (Medium)' },
    ] },
  });
  return { run, events, log: new LightweightLog(join(cwd, 'lightweight-runs.jsonl')) };
}

test('native transport SUCCESS carries one READY and one ACCEPT', async t => {
  const { run, events } = nativeRun(t, ready);
  const { code, out } = await run();
  assert.equal(code, 0);
  assert.equal(out.assurance_badge, 'HALO_LIGHTWEIGHT');
  assert.deepEqual(events.filter(e => e.event === 'end').map(e => e.status), ['READY', 'ACCEPT']);
});

for (const status of ['BLOCKED', 'NEEDS_DEEP', 'COMPLETED', 'PLANNING_COMPLETED']) {
  const workerResult = { status, blockers: ['unfinished'], response: JSON.stringify(ready) };
  const expected = status.endsWith('COMPLETED') ? 'INVALID_WORKER_RESULT' : status;
  test(`native ${status} cannot be replaced by nested READY`, async t => {
    const { run, events, log } = nativeRun(t, workerResult);
    const { code, out } = await run();
    assert.equal(code, 2);
    assert.equal(out.status, expected);
    assert.deepEqual(events.filter(e => e.event === 'end').map(e => e.status), [status]);
    const record = log.getByRunId(out.run_id);
    assert.equal(record.worker_result.response_conflict, true);
    assert.ok(!record.assurance_badge && !record.halo_review);
  });
  test(`supplied ${status} cannot be replaced by nested READY`, async t => {
    const { run } = fixture(t);
    const result = await run({ workerResult }, { invokeHalo: () => assert.fail('unexpected Halo') });
    assert.equal(result.status, expected);
    assert.equal(result.verified, false);
    assert.equal(result.record.worker_result.response_conflict, true);
    assert.ok(!result.record.assurance_badge);
  });
}

test('native bound REVISE cannot be replaced by nested ACCEPT', async t => {
  const { run, events, log } = nativeRun(t, ready, true);
  await assert.rejects(run(), { message: /REVISE/, response_conflict: true });
  assert.deepEqual(events.filter(e => e.event === 'end').map(e => e.status), ['READY', 'REVISE']);
  assert.ok(!log.readAll().some(row => row.assurance_badge));
});

test('supplied worker and bound REVISE cannot be promoted by nested ACCEPT', async t => {
  const { run } = fixture(t);
  await assert.rejects(run({ workerResult: ready }, {
    invokeHalo: req => ({ ...req, verdict: 'REVISE', response: JSON.stringify({ ...req, verdict: 'ACCEPT' }) }),
  }), { message: /REVISE/, response_conflict: true });
});

for (const status of ['COMPLETED', 'PLANNING_COMPLETED']) {
  test(`nested ${status} cannot promote a worker packet`, async t => {
    const { run } = fixture(t);
    const result = await run({ workerResult: { status: 'BLOCKED', response: JSON.stringify({ status }) } },
      { invokeHalo: () => assert.fail('unexpected Halo') });
    assert.equal(result.status, 'BLOCKED');
    assert.equal(result.record.worker_result.response_conflict, true);
    assert.ok(!result.record.assurance_badge);
  });
}

for (const status of ['BLOCKED', 'NEEDS_DEEP', 'REROUTE_REQUIRED', 'DONE', 'UNKNOWN_STATUS']) {
  const details = status === 'BLOCKED' ? { blockers: ['missing context'] }
    : status === 'NEEDS_DEEP' ? { escalation_needs: ['design advice'] }
    : status === 'REROUTE_REQUIRED' ? { reroute_to: 'bobcat', reason: 'needs commands' } : {};
  const workerResult = { ...ready, status, ...details };
  test(`Track L CLI stops full Bobcat ${status} without review`, async t => {
    const { run, calls, log } = planless(t, workerResult);
    const { code, out } = await run();
    assert.equal(code, 2);
    assert.equal(out.results[0].bobcat_access, 'full');
    assert.equal(out.status, status);
    assert.deepEqual(calls, ['bobcat']);
    const row = log.getByRunId(out.run_id);
    assert.equal(row.status, status);
    assert.ok(!row.assurance_badge && !row.halo_review);
    for (const [key, value] of Object.entries(details)) assert.deepEqual(row.worker_result[key], value);
  });
  test(`Track L stops supplied ${status} without review`, async t => {
    const { run, log } = fixture(t);
    const result = await run({ workerResult }, { invokeHalo: () => assert.fail('unexpected review') });
    assert.equal(result.verified, false);
    assert.equal(result.status, status);
    assert.equal(log.getByRunId('one').worker_result.status, status);
    assert.ok(!result.record.assurance_badge && !result.record.halo_review);
  });
}

test('planless CLI binds Halo to the reported files', async t => {
  const { cwd, run, log } = planless(t, ready);
  const { code, out } = await run();
  assert.equal(code, 0);
  const expected = computeDiffDigest(['doc.txt'], { cwd });
  assert.notEqual(expected, computeDiffDigest([]));
  assert.equal(log.getByRunId(out.run_id).halo_review.reviewed_diff_digest, expected);
});

test('planless CLI rejects drift during Halo', async t => {
  const { run, log, calls } = planless(t, ready, file => writeFileSync(file, 'changed'));
  await assert.rejects(run(), /STALE/);
  assert.deepEqual(calls, ['bobcat', 'strix-halo']);
  assert.ok(!log.readAll().some(row => row.status === 'COMPLETED'));
});

for (const changes_made of [[], ['missing.txt'], ['doc.txt', 'missing.txt'], ['doc\0.txt']]) {
  test(`planless CLI refuses unbound files: ${JSON.stringify(changes_made)}`, async t => {
    const { run, log, calls } = planless(t, { ...ready, changes_made });
    const { code, out } = await run();
    assert.equal(code, 2);
    assert.deepEqual(calls, ['bobcat']);
    const row = log.getByRunId(out.run_id);
    assert.equal(row.status, 'BLOCKED');
    assert.ok(!row.assurance_badge);
  });
}

test('Track L refuses stale Halo when files change during review and requires a fresh review', async t => {
  const { file, log, run } = fixture(t);
  const reviews = [];
  const deps = {
    invokeWorker: () => ({ status: 'READY', changes_made: ['doc.txt'], verification_evidence: ['read'] }),
    invokeHalo(req) {
      reviews.push(req.reviewed_diff_digest);
      if (reviews.length === 1) writeFileSync(file, 'different');
      return { ...req, verdict: 'ACCEPT' };
    },
  };
  await assert.rejects(run({}, deps), /STALE/i);
  assert.ok(!log.readAll().some(row => row.status === 'COMPLETED'));
  const fresh = await run({}, deps);
  assert.equal(fresh.record.status, 'COMPLETED');
  assert.equal(reviews.length, 2);
  assert.notEqual(reviews[0], reviews[1]);
  assert.equal(log.getByRunId('one').halo_review.reviewed_diff_digest, reviews[1]);
});

test('Track L records BLOCKED without a badge or reviewer and can resume', async t => {
  const { log, run } = fixture(t);
  const blockers = ['not enough context'];
  let reviews = 0;
  const deps = {
    invokeWorker: () => ({ status: 'BLOCKED', blockers }),
    invokeHalo(req) { reviews++; return { ...req, verdict: 'ACCEPT' }; },
  };
  const result = await run({}, deps);
  assert.equal(log.getByRunId('one').status, 'BLOCKED');
  assert.equal(result.status, 'BLOCKED');
  assert.equal(reviews, 0);
  assert.ok(!result.assurance_badge);
  const row = log.getByRunId('one');
  assert.equal(row.status, 'BLOCKED');
  assert.deepEqual(row.worker_result.blockers, blockers);
  assert.ok(!row.assurance_badge);
  assert.ok(!row.halo_review);
  deps.invokeWorker = () => ({ status: 'READY', changes_made: ['doc.txt'], verification_evidence: ['read'] });
  assert.equal((await run({}, deps)).record.status, 'COMPLETED');
  assert.equal(reviews, 1);
});

test('Track L discovery cannot restore commands or edits under explicit no_shell', async t => {
  const { run } = fixture(t);
  let access;
  const decisions = [];
  await run({ task: 'Find references to doc.txt', requiresMutation: false, bobcatAccess: 'no_shell' }, {
    invokeWorker(role, packet, opts) {
      access = opts.bobcatAccess;
      for (const [name, args] of [['run_command', { CommandLine: 'ls' }], ['write_file', { Path: 'doc.txt' }]]) {
        const proc = spawnSync('python3', ['hooks/shell-safety-guard.py'], {
          cwd: new URL('../', import.meta.url), env: { ...process.env, NTG_ACTIVE_ROLE: role, NTG_BOBCAT_ACCESS: access },
          input: JSON.stringify({ toolCall: { name, args } }), encoding: 'utf8',
        });
        assert.equal(proc.status, 0, proc.stderr);
        decisions.push(JSON.parse(proc.stdout).decision);
      }
      return { status: 'READY', facts: ['read doc.txt'], verification_evidence: ['read'] };
    },
    invokeHalo: req => ({ ...req, verdict: 'ACCEPT' }),
  });
  assert.deepEqual(decisions, ['deny', 'deny']);
  const authority = getRoleAuthority('bobcat', { bobcatAccess: access });
  assert.equal(access, bobcatAccess('no_shell', 'read_only'));
  assert.equal(access, bobcatAccess('read_only', 'no_shell'));
  assert.equal(access, bobcatAccess(access, 'full', 'read_only'));
  assert.equal(authority.canRunCommand, false);
  assert.equal(authority.canMutateProjectFiles, false);
});

test('controller preserves explicit no_shell through discovery routing', async t => {
  const { cwd, log } = fixture(t);
  let access;
  const controller = new SteamrollerController({
    lightweightLog: log, cwd,
    invokeSpecialist(role, packet, options) {
      if (role === 'strix-halo') return { ...packet, verdict: 'ACCEPT' };
      access = options.bobcatAccess;
      return { status: 'READY', facts: ['doc.txt'], verification_evidence: ['read'] };
    },
  });
  await controller.runTrackL({
    task: 'Locate all callers', boundedScope: ['doc.txt'], requiresMutation: false,
    bobcatAccess: 'no_shell', runId: 'controller', piledriverMode: 'never',
  });
  assert.equal(access, 'read_only_no_shell');
});
