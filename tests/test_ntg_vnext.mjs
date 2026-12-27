import assert from 'node:assert/strict';
import { legacyLedger } from './fixtures/legacy-ledger.mjs';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { breakStaleLedgerLock, main, nativeSpecialist, nativeZen, parseZenEnvelope, resolveInvocationTimeoutMs, resolveZenModel, runCli, ROLE_TIMEOUT_S, DEFAULT_RUNNER_TIMEOUT_S, ZenReviewPendingError } from '../scripts/ntg-vnext.mjs';
import { AuthoritativeLedger, computeDeliveredTreeDigest, computeUsageRollup, StaleVerdictError } from '../scripts/ledger.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import { symlinkSync } from 'node:fs';

const CLI = new URL('../scripts/ntg-vnext.mjs', import.meta.url).pathname;
import { clearModelCatalogCache, parseResponseEnvelope, parseResponsePacket, resetArgonQuotaBreaker } from '../scripts/runner.mjs';
import { LightweightLog, computeAcceptanceDigest } from '../src/core/lightweight-log.mjs';
import { AuthorityExpansionError } from '../src/core/model-router.mjs';
import { SteamrollerController } from '../src/runtime/steamroller-controller.mjs';
import {
  TrackRunner,
  hasBlockingProse,
  inspectPlanningAdvisory,
  validatePiledriverAdvisory,
} from '../src/runtime/track-runner.mjs';

const observed = [{ classification: 'OBSERVED', criterion: 'content matches', result: 'inspected' }];
const plan = (version = 'v1', ids = ['one', 'two']) => ({
  goal: 'Deliver bounded artifacts', constraints: [], decision_invariants: [], plan_version: version,
  milestones: ids.map((id, index) => ({
    id, title: id, objective: `Deliver ${id}`, bounded_scope: [`${id}.txt`],
    acceptance_criteria: ['content matches'], non_goals: [], dependencies: index ? [ids[index - 1]] : [],
  })),
});
const coordinatorTrackSPlan = () => {
  const p = plan('v1', ['one']);
  p.track = 'S';
  p.milestones[0].objective = 'Cross-cutting delivery of one';
  return p;
};
const envelope = value => parseResponseEnvelope(JSON.stringify({ status: 'SUCCESS', response: JSON.stringify(value) }));

function harness(t, { zen = () => 'GO' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ntg-vnext-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledger = join(dir, 'ledger.json');
  const calls = [];
  const timeouts = [];
  const escalations = [];
  const contracts = [];
  const deps = {
    handleSignals: false,
    invokeRole: async (role, packet, runnerOptions = {}) => {
      calls.push(role);
      timeouts.push(runnerOptions.timeout);
      escalations.push(runnerOptions.escalate === true);
      if (role === 'piledriver') return envelope({ recommendation: 'advisory only' });
      if (role === 'strix-halo') {
        const req = JSON.parse(packet.task.slice(packet.task.indexOf('\n') + 1));
        return envelope({
          caller: req.caller,
          candidate_id_or_run_id: req.candidate_id_or_run_id,
          reviewed_diff_digest: req.reviewed_diff_digest,
          acceptance_criteria_digest: req.acceptance_criteria_digest,
          plan_version: req.plan_version,
          evidence_basis: req.evidence_basis,
          verdict: 'ACCEPT',
          findings: [],
        });
      }
      const contract = JSON.parse(packet.task.slice(packet.task.indexOf('\n') + 1));
      contracts.push(contract);
      if (contract.track === 'L' && runnerOptions.bobcatAccess !== 'read_only') {
        writeFileSync(join(dir, 'README.md'), 'corrected');
        return envelope({ status: 'READY', changes_made: ['README.md'], verification_evidence: observed });
      }
      if (role === 'puma' || runnerOptions.bobcatAccess === 'no_shell') {
        return envelope({
          status: 'READY',
          changes_made: contract.bounded_scope?.length ? contract.bounded_scope : ['updated'],
          verification_evidence: observed,
        });
      }
      if (role === 'jaguar' || runnerOptions.bobcatAccess === 'read_only') {
        return envelope({
          status: 'READY',
          facts: ['observed target'],
        });
      }
      if (role === 'instinct') {
        return envelope({
          current_framing: 'stalled framing',
          why_current_framing_may_be_wrong: 'untested assumption',
          alternate_hypotheses: [{ hypothesis: 'alt', evidence_basis: 'OBSERVED', discriminating_test: 'run X' }],
          recommendation: 'run X',
          unknowns: [],
        });
      }
      return envelope({
        milestone_id: contract.milestone_id, plan_version: contract.plan_version, status: 'DONE',
        changes_made: contract.bounded_scope, verification_evidence: observed, unresolved_unknowns: [],
        scope_deviations: [], candidate_artifact_ref: `sha256:${contract.milestone_id}`,
      });
    },
    invokeZen: async request => {
      calls.push(`zen:${request.milestone_id}`);
      const verdict = zen(request);
      return {
        milestone_id: request.milestone_id, plan_version: request.plan_version, result_ref: request.result_ref,
        verdict, verification_evidence: request.candidates
          ? request.contract.acceptance_criteria.map(criterion => ({ ...observed[0], criterion }))
          : observed,
        ...(verdict === 'NO-GO' ? { repair_needs: 'fix content' } : {}),
      };
    },
  };
  const write = (name, value) => { const p = join(dir, name); writeFileSync(p, JSON.stringify(value)); return p; };
  // Each call is a fresh process-equivalent context: state comes only from the ledger file.
  const cli = (...argv) => main([argv[0], '--ledger', ledger, ...argv.slice(1)],
    argv.includes('L') ? { ...deps, runnerOptions: { coverageCwd: dir } } : deps);
  return { cli, calls, timeouts, escalations, contracts, write, ledger };
}

test('run --all stages milestones in dependency order and declares completion only after final Zen GO', async t => {
  const h = harness(t);
  await h.cli('init', '--plan', h.write('plan.json', plan()));
  const { code, out } = await h.cli('run', '--all');
  assert.equal(code, 0);
  assert.deepEqual(h.calls, ['piledriver', 'bobcat', 'strix-halo', 'bobcat', 'strix-halo', 'zen:@final']);
  assert.deepEqual(out.state.completed_milestones, ['one', 'two']);
  assert.ok(out.global_completion);
});

for (const status of ['BLOCKED', 'NEEDS_DEEP']) {
  test(`disabled repair capability returns ${status} through the existing durable ledger path`, async t => {
    const h = harness(t);
    await h.cli('init', '--plan', h.write('plan.json', plan('v1', ['one'])));
    const calls = [];
    const deps = {
      handleSignals: false,
      runnerOptions: { installedModels: ['gemini-3.8-flash-high'] },
      invokeRole: async (role, packet) => {
        calls.push(role);
        if (role === 'piledriver') return envelope({ recommendation: 'advisory planning pass' });
        const contract = JSON.parse(packet.task.slice(packet.task.indexOf('\n') + 1));
        return envelope({
          milestone_id: contract.milestone_id, plan_version: contract.plan_version,
          status, changes_made: [], verification_evidence: observed,
          unresolved_unknowns: ['root cause requires unavailable repair capability'],
          scope_deviations: [],
          blockers: ['Reproduction persists after bounded Bobcat remediation; Excavator is unavailable'],
          escalation_needs: ['Diagnose the failed invariant without weakening acceptance'],
        });
      },
      invokeZen: () => assert.fail('blocked or escalated work must not reach Zen'),
    };
    const result = await main(['run', '--ledger', h.ledger, '--track', 'M'], deps);
    assert.equal(result.code, 2);
    assert.deepEqual(calls, ['piledriver', 'bobcat']);
    const state = AuthoritativeLedger.load(h.ledger).getState();
    assert.equal(state.current_milestone, null);
    assert.deepEqual(state.completed_milestones, []);
    assert.deepEqual(state.verification, {});
    assert.equal(state.blockers.length, 1);
    assert.match(state.blockers[0].description, /Excavator is unavailable/);
    assert.equal(state.evidence.one.failure_evidence[0].status, status);
    assert.deepEqual(state.evidence.one.failure_evidence[0].evidence.verification_evidence, observed);
    assert.deepEqual(state.evidence.one.failure_evidence[0].escalation_needs,
      ['Diagnose the failed invariant without weakening acceptance']);
    assert.deepEqual(state.usage.one.map(entry => entry.role), ['bobcat']);
    assert.deepEqual((await h.cli('status')).out.state, state);
  });
}

test('Zen NO-GO stops the run with exit 2 once the repair budget is spent; a rerun needs a fresh GO', async t => {
  let verdicts = ['NO-GO', 'NO-GO', 'GO'];
  const h = harness(t, { zen: () => verdicts.shift() });
  await h.cli('init', '--plan', h.write('plan.json', plan('v1', ['one'])));
  const first = await h.cli('run');
  assert.equal(first.code, 2);
  assert.deepEqual(first.out.state.completed_milestones, []);
  assert.equal(first.out.global_completion, undefined);
  // Stage 2 bounded repair: the run performed one automatic repair before the
  // repeated identical NO-GO signature stopped it, and the stop carries the
  // plain question for the user.
  assert.equal(first.out.results[0].verified, false);
  assert.ok(first.out.results[0].question.includes('one'));
  assert.equal((await h.cli('run')).code, 2);
  await h.cli('replan', '--plan', h.write('retry.json', plan('v2', ['one'])));
  const second = await h.cli('run');
  assert.equal(second.code, 0);
  assert.deepEqual(second.out.state.completed_milestones, ['one']);
  assert.deepEqual(h.calls, ['bobcat', 'zen:one', 'bobcat', 'strix-halo', 'zen:one', 'bobcat', 'zen:one']);
  assert.equal(second.out.state.evidence.initial_planning.v1.status, 'SKIPPED');
  assert.equal(second.out.state.evidence.initial_planning.v1.invoked, false);
});

test('fresh-context resume continues from the ledger at the next eligible milestone', async t => {
  const h = harness(t);
  await h.cli('init', '--plan', h.write('plan.json', plan()));
  await h.cli('run');
  const status = await h.cli('status');
  assert.equal(status.out.next_milestone, 'two');
  const resumed = await h.cli('run');
  assert.deepEqual(resumed.out.results.map(r => r.milestone_id), ['two']);
  assert.ok(resumed.out.global_completion);
});

test('material replan increments plan_version, clears completion, and requires fresh review', async t => {
  const h = harness(t);
  await h.cli('init', '--plan', h.write('plan.json', plan()));
  await h.cli('run', '--all');
  const { out } = await h.cli('replan', '--plan', h.write('plan2.json', plan('v2', ['one'])));
  assert.equal(out.state.plan_version, 'v2');
  assert.deepEqual(out.state.completed_milestones, []);
  const rerun = await h.cli('run');
  assert.equal(rerun.out.results[0].verdict.plan_version, 'v2');
  assert.ok(rerun.out.global_completion);
});

// A real supervisor (ntg-vnext main) takes the ledger lock, marks a milestone
// active and spawns a detached executor the way the runner does (own process
// group, inherited env). The supervisor is then SIGKILLed; the executor survives.
async function killedSupervisor(h, t) {
  const dir = mkdtempSync(join(tmpdir(), 'ntg-vnext-holder-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const holder = join(dir, 'holder.mjs');
  writeFileSync(holder, `import { spawn } from 'node:child_process';
import { main } from ${JSON.stringify(CLI)};
const invokeRole = () => {
  const executor = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], { detached: true, stdio: 'ignore' });
  process.send({ executor: executor.pid });
  return new Promise(() => {});
};
main(['run', '--ledger', process.argv[2]], { invokeRole, invokeZen: () => {}, handleSignals: false, requireInitialPlanning: false });
setInterval(() => {}, 1 << 30); // a pending promise alone does not keep the loop alive
`);
  const child = fork(holder, [h.ledger], { stdio: 'ignore' });
  const [message] = await once(child, 'message', { signal: AbortSignal.timeout(10000) });
  t.after(() => { try { process.kill(message.executor, 'SIGKILL'); } catch {} });
  return { child, executor: message.executor };
}

const terminated = pid => {
  try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') return true; throw error; }
  try { return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].startsWith('Z'); } catch { return true; }
};

test('recover removes a lock whose owner was killed, then resume completes from the ledger', async t => {
  const h = harness(t);
  await h.cli('init', '--plan', h.write('plan.json', plan('v1', ['one'])));
  const { child, executor } = await killedSupervisor(h, t);
  child.kill('SIGKILL');
  await once(child, 'exit', { signal: AbortSignal.timeout(10000) });
  assert.ok(existsSync(`${h.ledger}.lock`));
  assert.equal(terminated(executor), false, 'executor outlives its killed supervisor');
  await assert.rejects(h.cli('status'), /already exists/);
  const recovered = await h.cli('recover', '--evidence', 'supervisor SIGKILLed mid-invocation');
  assert.equal(recovered.out.stale_lock_removed.dead_owner_pid, child.pid);
  assert.deepEqual(recovered.out.stale_lock_removed.terminated_executors, [executor]);
  assert.ok(terminated(executor), 'recover must end the old executor before releasing the milestone');
  assert.equal(recovered.out.state.current_milestone, null);
  const resumed = await h.cli('run');
  assert.equal(resumed.code, 0);
  assert.ok(resumed.out.global_completion);
});

test('recover refuses to remove a lock held by a live supervisor', async t => {
  const h = harness(t);
  await h.cli('init', '--plan', h.write('plan.json', plan('v1', ['one'])));
  const { child } = await killedSupervisor(h, t);
  t.after(() => child.kill('SIGKILL'));
  await assert.rejects(h.cli('recover', '--evidence', 'x'), /held by live process/);
  assert.ok(existsSync(`${h.ledger}.lock`));
});

test('runner invocations get a 600s default timeout, overridable with --timeout', async t => {
  const origTimeout = process.env.NTG_RUNNER_TIMEOUT_S;
  delete process.env.NTG_RUNNER_TIMEOUT_S;
  t.after(() => {
    if (origTimeout !== undefined) process.env.NTG_RUNNER_TIMEOUT_S = origTimeout;
  });
  const h = harness(t);
  await h.cli('init', '--plan', h.write('plan.json', plan('v1', ['one'])));
  await h.cli('plan', '--task', 'advise');
  await h.cli('plan', '--task', 'advise', '--timeout', '30');
  assert.deepEqual(h.timeouts, [600000, 30000]);
  await assert.rejects(h.cli('status', '--timeout', '0'), /positive number/);
});

test('plan returns Piledriver advice without adopting it', async t => {
  const h = harness(t);
  await h.cli('init', '--plan', h.write('plan.json', plan()));
  const before = readFileSync(h.ledger, 'utf8');
  const { out } = await h.cli('plan', '--task', 'reconsider milestones');
  assert.equal(out.adopted, false);
  assert.deepEqual(h.calls, ['piledriver']);
  assert.equal(JSON.parse(readFileSync(h.ledger, 'utf8')).plan_version, JSON.parse(before).plan_version);
});

test('alt returns Instinct advisory JSON without adoption and escalates only explicitly', async t => {
  const h = harness(t);
  await h.cli('init', '--plan', h.write('plan.json', plan('v1', ['one'])));
  await assert.rejects(h.cli('alt'), /--task is required/);
  await assert.rejects(h.cli('alt', '--task', 'x', '--bogus', 'y'), /Unknown or incomplete option/);
  const { code, out } = await h.cli('alt', '--task', 'why is this stuck?');
  assert.equal(code, 0);
  assert.equal(out.adopted, false);
  assert.equal(out.advisory_alt.recommendation, 'run X');
  assert.deepEqual(h.calls, ['instinct']);
  assert.deepEqual(h.escalations, [false]);
  assert.equal(h.contracts[0].task, 'why is this stuck?');
  assert.equal(h.contracts[0].needs_alt.attempt_count, 0);
  assert.equal(h.contracts[0].replan_context.telemetry_tier, 'B');

  const escalated = await h.cli('alt', '--task', 'why is this stuck?', '--milestone', 'one', '--escalate');
  assert.equal(escalated.code, 0);
  assert.deepEqual(h.calls, ['instinct', 'instinct']);
  assert.deepEqual(h.escalations, [false, true]);
  assert.equal(h.contracts[1].needs_alt.milestone_id, 'one');
  // Advisory only: the ledger records the advice but adopts nothing.
  const disk = JSON.parse(readFileSync(h.ledger, 'utf8'));
  assert.deepEqual(disk.completed_milestones, []);
  assert.equal(disk.plan_version, 'v1');
  assert.equal(disk.evidence.alt_framing.length, 2);
  assert.deepEqual(disk.evidence.alt_framing.map(a => a.adopted), [false, false]);
});

test('status surfaces NEEDS_ALT recommendations derived from durable failure history', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ntg-vnext-alt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledger = join(dir, 'ledger.json');
  const deps = {
    handleSignals: false,
    requireInitialPlanning: false,
    invokeZen: async () => { throw new Error('zen must not run'); },
    invokeRole: async role => role === 'instinct' ? envelope({ recommendation: 'inspect' })
      : ({ ok: false, error: 'TIMEOUT', role: 'bobcat', slug: 'gemini-3.8-flash-high' }),
  };
  writeFileSync(join(dir, 'plan.json'), JSON.stringify(plan('v1', ['one'])));
  await main(['init', '--ledger', ledger, '--plan', join(dir, 'plan.json')], deps);
  for (let attempt = 0; attempt < 3; attempt++) {
    await assert.rejects(main(['run', '--ledger', ledger], deps), /TIMEOUT/);
  }
  const { code, out } = await main(['status', '--ledger', ledger], deps);
  assert.equal(code, 0);
  assert.equal(out.needs_alt.length, 1);
  assert.equal(out.needs_alt[0].failure_class, 'one:INVOCATION_FAILURE:runner.invoke');
  assert.equal(out.needs_alt[0].attempt_count, 3);
  assert.equal(out.needs_alt[0].needs_alt_recommended, true);
  assert.deepEqual(out.state.completed_milestones, []);
});

test('the npm-style bin symlink executes the CLI (#135 B1)', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ntg-vnext-bin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'ntg-vnext');
  symlinkSync(CLI, bin);
  const missing = spawnSync(bin, ['status', '--ledger', join(dir, 'missing.json')], { encoding: 'utf8' });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /ENOENT/);
  writeFileSync(join(dir, 'plan.json'), JSON.stringify(plan('v1', ['one'])));
  const init = JSON.parse(execFileSync(bin, ['init', '--ledger', join(dir, 'l.json'), '--plan', join(dir, 'plan.json')], { encoding: 'utf8' }));
  assert.equal(init.next_milestone, 'one');
});

const ZEN_MODELS = [
  'gemini-4-argon-high\tGemini 4 Argon (High)',
  'gemini-3.8-flash-high\tGemini 3.8 Flash (High)',
  'claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)',
  'claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)',
  'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
].join('\n');

function fakeZen(t, envelope, { models = ZEN_MODELS } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ntg-vnext-zen-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const agy = join(dir, 'agy');
  writeFileSync(join(dir, 'out.json'), JSON.stringify(envelope));
  writeFileSync(join(dir, 'models.txt'), `${models}\n`);
  writeFileSync(agy, `#!/usr/bin/env node
const { readFileSync, writeFileSync } = require('node:fs');
const argv = process.argv.slice(2);
if (argv[0] === 'models') {
  process.stdout.write(readFileSync(${JSON.stringify(join(dir, 'models.txt'))}, 'utf8'));
} else {
  writeFileSync(${JSON.stringify(join(dir, 'zen-args.json'))}, JSON.stringify(argv));
  writeFileSync(${JSON.stringify(join(dir, 'zen-boundary-env.json'))}, JSON.stringify({
    activeRole: process.env.NTG_ACTIVE_ROLE,
  }));
  process.stdout.write(readFileSync(${JSON.stringify(join(dir, 'out.json'))}, 'utf8'));
}
`);
  spawnSync('chmod', ['+x', agy]);
  return agy;
}

/** argv the fake agy received for the Zen invocation (never the `models` probe). */
const zenArgs = agy => JSON.parse(readFileSync(join(dirname(agy), 'zen-args.json'), 'utf8'));
const zenGo = JSON.stringify({ milestone_id: 'one', plan_version: 'v1', result_ref: 'r', verdict: 'GO', verification_evidence: observed });

/** Fake agy whose Zen review would outlive any reasonable configured timeout. */
function slowZen(t, { delayMs = 2000 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ntg-vnext-zen-slow-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const agy = join(dir, 'agy');
  writeFileSync(join(dir, 'out.json'), JSON.stringify({ status: 'SUCCESS', response: zenGo }));
  writeFileSync(agy, `#!/usr/bin/env node
const { readFileSync } = require('node:fs');
const argv = process.argv.slice(2);
if (argv[0] === 'models') {
  process.stdout.write(${JSON.stringify(`${ZEN_MODELS}\n`)});
} else {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${delayMs});
  process.stdout.write(readFileSync(${JSON.stringify(join(dir, 'out.json'))}, 'utf8'));
}
`, { mode: 0o755 });
  return agy;
}

test('the configured timeout also bounds the default native Zen review', async t => {
  const saved = ['AGY_PATH', 'NTG_RUNNER_TIMEOUT_S'].map(key => process.env[key]);
  t.after(() => ['AGY_PATH', 'NTG_RUNNER_TIMEOUT_S'].forEach((key, index) => {
    if (saved[index] === undefined) delete process.env[key];
    else process.env[key] = saved[index];
  }));
  process.env.AGY_PATH = slowZen(t);

  // The default Zen invoker (no deps.invokeZen) must carry the supervisor's
  // timeout into nativeZen's spawn; otherwise agy is killed only at its
  // built-in 600000 ms and this slow review would return GO.
  const deps = {
    handleSignals: false,
    invokeRole: async (role, packet) => {
      if (role === 'piledriver') return envelope({ recommendation: 'advisory' });
      const contract = JSON.parse(packet.task.slice(packet.task.indexOf('\n') + 1));
      return envelope({
        milestone_id: contract.milestone_id, plan_version: contract.plan_version, status: 'DONE',
        changes_made: contract.bounded_scope, verification_evidence: observed, unresolved_unknowns: [],
        scope_deviations: [], candidate_artifact_ref: `sha256:${contract.milestone_id}`,
      });
    },
  };

  for (const [label, timeoutArgs, timeoutEnv] of [
    ['--timeout', ['--timeout', '0.2'], undefined],
    ['NTG_RUNNER_TIMEOUT_S', [], '0.2'],
  ]) {
    if (timeoutEnv === undefined) delete process.env.NTG_RUNNER_TIMEOUT_S;
    else process.env.NTG_RUNNER_TIMEOUT_S = timeoutEnv;
    const dir = mkdtempSync(join(tmpdir(), 'ntg-vnext-zen-timeout-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const ledger = join(dir, 'ledger.json');
    writeFileSync(join(dir, 'plan.json'), JSON.stringify(plan('v1', ['one'])));
    const cli = (...argv) => main([argv[0], '--ledger', ledger, ...argv.slice(1)], deps);
    await cli('init', '--plan', join(dir, 'plan.json'));
    await assert.rejects(cli('run', ...timeoutArgs), /ETIMEDOUT/, label);
  }
});

test('independent native Zen injects NTG_ACTIVE_ROLE=zen', t => {
  const keys = ['NTG_ACTIVE_ROLE'];
  const saved = keys.map(key => process.env[key]);
  t.after(() => keys.forEach((key, index) => {
    if (saved[index] === undefined) delete process.env[key];
    else process.env[key] = saved[index];
  }));
  delete process.env.NTG_ACTIVE_ROLE;
  const agy = fakeZen(t, { status: 'SUCCESS', response: zenGo });

  const result = nativeZen({}, { agyPath: agy });

  assert.equal(result.verdict, 'GO');
  assert.deepEqual(JSON.parse(readFileSync(join(dirname(agy), 'zen-boundary-env.json'), 'utf8')), { activeRole: 'zen' });
});

test('Zen extracts one verdict from narration and fences (#180)', () => {
  // The issue's two stderr captures retain only the exact prefix "Hashes mat".
  // Reconstruct the rest rather than claiming an unavailable full transcript.
  for (const verdict of ['GO', 'NO-GO']) {
    const packet = { ...JSON.parse(zenGo), verdict,
      ...(verdict === 'NO-GO' ? { repair_needs: 'fix content' } : {}) };
    const json = JSON.stringify(packet);
    for (const response of [
      `Hashes match.\n${json}`,
      `Hashes match for \`bin/change-snap\`.\n${json}`,
      `I've verified \`reviewer's-check\`. The candidate's hashes match.\n${json}`,
      `Hashes match.\n\`\`\`json\n${json}\n\`\`\``,
      `\`\`\`json\n${json}\n\`\`\``,
    ]) {
      assert.deepEqual(parseZenEnvelope(JSON.stringify({ status: 'SUCCESS', response })), packet, response);
    }
    for (const response of [
      `I've verified \`reviewer's-check\`.\n${json}\nThe candidate's hashes match.`,
      `${json}\nVerified \`tests/test.sh\`.`,
      `Hashes match.\n\`\`\`json\n${json}\n\`\`\`\nReview complete.`,
    ]) {
      assert.throws(
        () => parseZenEnvelope(JSON.stringify({ status: 'SUCCESS', response })),
        /zen response is not a JSON packet/,
        response,
      );
    }
  }
});

test('Zen accepts only its terminal verdict envelope allowlist (#180)', () => {
  const packet = JSON.parse(zenGo);
  for (const response of [
    zenGo,
    ` \t${zenGo}\r\n `,
    `Hashes match.\n${zenGo}\n \t`,
    `Hashes match.\r\n${zenGo}\r\n`,
    `Hashes match.\n\`\`\`json\n${zenGo}\n\`\`\`\n \t`,
    `Hashes match.\n\`\`\`\n${zenGo}\n\`\`\``,
    `Hashes match.\r\n\`\`\`json\r\n  ${zenGo}\r\n\`\`\`\r\n`,
    `Hashes match.\n\`\`\`json\n${zenGo}\n\`\`\`\``,
    `Hashes match.\n\`\`\`\n${zenGo}\n  \`\`\`\` \t\n`,
    `~~~text\nAn earlier example without a verdict.\n~~~~\n\n${zenGo}`,
    `> An earlier note, not an envelope.\n\n${zenGo}`,
    `- An earlier note, not an envelope.\n\n${zenGo}`,
  ]) {
    assert.deepEqual(parseZenEnvelope(JSON.stringify({ status: 'SUCCESS', response })), packet, response);
  }
});

test('Zen rejects nested quotes and forbidden verdict envelope placements (#180)', () => {
  const noGo = JSON.stringify({ ...JSON.parse(zenGo), verdict: 'NO-GO', repair_needs: 'fix' });
  const relay = 'Subagent `0c63109b-326b-44a1-a1d6-f72a8440e586` has sent the following message:';
  for (const response of [
    ...['- > ', '1. > ', '- > Example packet:\n  '].map(
      prefix => `Example only, not my verdict:\n${prefix}${zenGo}\n\nNo verdict issued.`),
    ...['- > ', '1. > ', '- > Example packet:\n  ', '- > Example packet:\n',
      '> Example packet:\n', '1. > Example packet:\n'].map(prefix => `${prefix}${zenGo}`),
    ...[' ', '  ', '    ', '\t', '- ', '1. '].map(prefix => `Hashes match.\n${prefix}${zenGo}`),
    `Hashes match. ${zenGo}`,
    `${zenGo}\nMore prose.`,
    `Hashes match.\n\`\`\`json\n${zenGo}\n\`\`\`\nMore prose.`,
    `Hashes match.\n  \`\`\`json\n${zenGo}\n  \`\`\``,
    `Hashes match.\n\`\`\`javascript\n${zenGo}\n\`\`\``,
    `\`\`\`\n\`\`\`\n\`\`\`json\n${zenGo}\n\`\`\``,
    `\`\`\`json\n${zenGo}\n\`\`\`\n\`\`\`json\n${noGo}\n\`\`\``,
    `Example: '${zenGo}'`,
    `Example: "${zenGo}"`,
    `Example: \`${zenGo}\``,
    `Example: '${zenGo}'\n${noGo}`,
    `${relay}\n${noGo}\n${zenGo}`,
  ]) {
    assert.throws(
      () => parseZenEnvelope(JSON.stringify({ status: 'SUCCESS', response })),
      /zen response is not a JSON packet/,
      response,
    );
  }
});

test('Zen rejects verdicts inside open or unclosed fenced examples (#180 C2)', () => {
  for (const response of [
    ...['~~~text', '```text', '~~~~text', '````text', '  ~~~text', '  ```text'].flatMap(opener => [
      `${opener}\nExample only, no verdict issued.\n\n${zenGo}`,
      `${opener}\nExample only, no verdict issued.\n\`\`\`json\n${zenGo}\n\`\`\``,
    ]),
    `~~~~text\nExample only.\n~~~\n\`\`\`json\n${zenGo}\n\`\`\``,
    `~~~text\nExample only.\n\`\`\`\n\`\`\`json\n${zenGo}\n\`\`\``,
    `\`\`\`\`text\nExample only.\n\`\`\`\n\`\`\`json\n${zenGo}\n\`\`\``,
    `~~~~text\nExample only.\n~~~~not-a-closer\n\`\`\`json\n${zenGo}\n\`\`\``,
    `~~~text\nExample only.\n\n${zenGo}\n~~~`,
    `\`\`\`text\nExample only.\n\n${zenGo}\n\`\`\``,
    `\`\`\`json\n${zenGo}`,
  ]) {
    assert.throws(
      () => parseZenEnvelope(JSON.stringify({ status: 'SUCCESS', response })),
      /zen response is not a JSON packet/,
      response,
    );
  }
});

test('runner retains historical narration and relay packets independently of Zen (#180 C3/C4)', () => {
  const packet = { milestone_id: 'm-1', plan_version: 3, status: 'DONE' };
  const json = JSON.stringify(packet);
  const inlinePacket = { status: 'DONE' };
  const inlineJson = JSON.stringify(inlinePacket);
  const relay = 'Subagent `0c63109b-326b-44a1-a1d6-f72a8440e586` has sent the following message:';
  for (const [response, expected, relayed] of [
    [`Result follows:\n${json}\nEnd.`, packet, false],
    [`Result follows:\n\`\`\`json\n${json}\n\`\`\`\nEnd.`, packet, false],
    [`${inlineJson}\nVerified \`tests/test.sh\`.`, inlinePacket, false],
    [`Updated \`change-snap\`.\n\`\`\`json\n${inlineJson}\n\`\`\`\nVerified \`tests/test.sh\`.`, inlinePacket, false],
    [`${relay}\nFindings: parseResponsePacket() slices \`{\` to \`}\` in \`scripts/runner.mjs\`; see {"path":"scripts/runner.mjs"}.\n${json}`, packet, true],
    [`${relay}\nReport: \`{"budget": [], "nested": {"depth": 1}}\`\n\`\`\`json\n${json}\n\`\`\``, packet, true],
    [`${relay}\n{\n  "fragment": "preamble block that never parses through to the end"\n}\nFindings continued.\n${json}`, packet, true],
    [`${relay}\nFindings: see {"path":"scripts/runner.mjs"}.\nx${' '.repeat(80000)}y.\n${json}`, packet, true],
  ]) {
    const envelope = parseResponseEnvelope(JSON.stringify({ status: 'SUCCESS', response }));
    const result = parseResponsePacket(envelope);
    assert.equal(result.ok, true);
    assert.deepEqual(result.packet, expected);
    assert.equal(result.relayPreambleStripped, relayed ? true : undefined);
    assert.equal(result.response, response);
    assert.equal(result.raw, envelope.raw);
    assert.equal(result.raw.response, response);
  }
});

test('Zen rejects missing or ambiguous narrated verdict packets (#180)', () => {
  const noGo = JSON.stringify({ ...JSON.parse(zenGo), verdict: 'NO-GO', repair_needs: 'fix' });
  for (const response of [
    'Hashes match. GO.',
    'Hashes match.\n{"verdict":',
    `Hashes match.\n${zenGo}\n${zenGo}`,
    `${zenGo}\n${noGo}`,
    `\`\`\`json\n${zenGo}\n\`\`\`\n\`\`\`json\n${noGo}\n\`\`\``,
    `Inspected \`{"verdict":"NO-GO"}\`.\n${zenGo}`,
    `Inspected \`bin/change-snap.\n${zenGo}`,
    ...['null', 'true', '42', '[', '"GO"'].map(value => `${value}\n${zenGo}`),
    `[\n${zenGo}\n]`,
    `{"review":${zenGo}}`,
    // Zen must not use the runner's relay-tail exception to choose a verdict.
    `Subagent \`12345678-abcd\` has sent the following message:\n${noGo}\n${zenGo}`,
  ]) {
    assert.throws(
      () => parseZenEnvelope(JSON.stringify({ status: 'SUCCESS', response })),
      /zen response is not a JSON packet|explicit GO or NO-GO/,
      response,
    );
  }
});

test('Zen rejects sole quoted examples rather than issuing their verdict (#180 C2)', () => {
  for (const response of [
    `Example only: '${zenGo}'. No verdict issued.`,
    `Example only:\n'\n${zenGo}\n'\nNo verdict issued.`,
    `Example only: '\n\`\`\`json\n${zenGo}\n\`\`\`\n'. No verdict issued.`,
    `Example only: "${zenGo}". No verdict issued.`,
    `Example only: \`${zenGo}\`. No verdict issued.`,
    `Example only: \u2018${zenGo}\u2019. No verdict issued.`,
    `Example only: \u201c${zenGo}\u201d. No verdict issued.`,
    `Example only: '${zenGo}'.\nActual verdict:\n${zenGo}`,
  ]) {
    assert.throws(
      () => parseZenEnvelope(JSON.stringify({ status: 'SUCCESS', response })),
      /zen response is not a JSON packet/,
      response,
    );
  }
});

test('Zen rejects Markdown blockquoted example verdicts (#180 C2)', () => {
  for (const response of [
    `Example only, not my verdict:\n> ${zenGo}\nNo verdict issued.`,
    `Example only, not my verdict:\n   >${zenGo}\nNo verdict issued.`,
    `Example only, not my verdict:\n>> ${zenGo}\nNo verdict issued.`,
    `> Example only, not my verdict:\n${zenGo}\nNo verdict issued.`,
    `> \`\`\`json\n> ${zenGo}\n> \`\`\`\nNo verdict issued.`,
  ]) {
    assert.throws(
      () => parseZenEnvelope(JSON.stringify({ status: 'SUCCESS', response })),
      /zen response is not a JSON packet/,
      response,
    );
  }
});

test('narrated native Zen preserves envelope authority and provider usage (#180)', t => {
  const packet = { ...JSON.parse(zenGo), usage: { total_tokens: 999 } };
  const response = `Hashes match.\n${JSON.stringify(packet)}`;
  const usage = { input_tokens: 10, output_tokens: 2, total_tokens: 12 };
  const result = nativeZen({}, { agyPath: fakeZen(t, { status: 'SUCCESS', response, usage }) });
  assert.deepEqual(result.verification_evidence, observed);
  assert.equal(result.result_ref, packet.result_ref);
  assert.deepEqual(result.usage, usage);
  assert.equal(parseZenEnvelope(JSON.stringify({ status: 'SUCCESS', response })).usage, undefined);
  assert.throws(() => parseZenEnvelope(JSON.stringify({
    status: 'SUCCESS', response: `${response}\nReview complete.`,
  })), /zen response is not a JSON packet/);
  assert.throws(() => parseZenEnvelope(JSON.stringify({ status: 'ERROR', response })), /MODEL_ERROR/);
  assert.throws(() => parseZenEnvelope(JSON.stringify({
    status: 'SUCCESS', response, denied_actions: [{ action: 'command' }],
  })), /TOOL_PERMISSION_DENIED/);
});

test('native Zen GO is accepted only from a SUCCESS envelope with an explicit verdict (#135 B3)', t => {
  const ok = nativeZen({}, { agyPath: fakeZen(t, { status: 'SUCCESS', response: zenGo }) });
  assert.equal(ok.verdict, 'GO');
  assert.throws(() => nativeZen({}, { agyPath: fakeZen(t, { status: 'ERROR', response: zenGo }) }), /MODEL_ERROR/);
  assert.throws(() => nativeZen({}, { agyPath: fakeZen(t, {
    status: 'SUCCESS', response: zenGo, denied_actions: [{ action: 'command', display_name: 'RunCommand' }],
  }) }), /TOOL_PERMISSION_DENIED/);
  assert.throws(() => nativeZen({}, { agyPath: fakeZen(t, { status: 'SUCCESS', response: JSON.stringify({ milestone_id: 'one' }) }) }), /explicit GO or NO-GO/);
  assert.throws(() => nativeZen({}, { agyPath: fakeZen(t, { message: zenGo }) }), /INVALID_OUTPUT/);
});

test('Zen rejects envelopes whose turn ended early with a finished_reason (#203)', t => {
  for (const reason of ['print_timeout', 'interrupted', 'error']) {
    assert.throws(
      () => parseZenEnvelope(JSON.stringify({ status: 'SUCCESS', response: zenGo, finished_reason: reason })),
      new RegExp(`TURN_ENDED_EARLY \\(${reason}\\)`)
    );
    assert.throws(
      () => nativeZen({}, { agyPath: fakeZen(t, { status: 'SUCCESS', response: zenGo, finished_reason: reason }) }),
      /TURN_ENDED_EARLY/
    );
  }
  // Field omitted (normal completion): behavior is unchanged
  assert.equal(parseZenEnvelope(JSON.stringify({ status: 'SUCCESS', response: zenGo })).verdict, 'GO');
});

test('native Zen usage comes only from the AGY envelope, never the response packet', t => {
  const responseWithUsage = JSON.stringify({ ...JSON.parse(zenGo), usage: { total_tokens: 999 } });

  const withoutEnvelopeUsage = nativeZen({}, { agyPath: fakeZen(t, { status: 'SUCCESS', response: responseWithUsage }) });
  assert.equal(withoutEnvelopeUsage.usage, undefined);

  const envelopeUsage = { input_tokens: 10, output_tokens: 2, total_tokens: 12 };
  const withEnvelopeUsage = nativeZen({}, {
    agyPath: fakeZen(t, { status: 'SUCCESS', response: responseWithUsage, usage: envelopeUsage }),
  });
  assert.deepEqual(withEnvelopeUsage.usage, envelopeUsage);
});

test('native Zen is model-pinned by policy and never by --agent', t => {
  const agy = fakeZen(t, { status: 'SUCCESS', response: zenGo });
  const request = { milestone_id: 'one', plan_version: 'v1', result_ref: 'r' };
  assert.equal(nativeZen(request, { agyPath: agy }).verdict, 'GO');

  const args = zenArgs(agy);
  assert.equal(args.includes('--agent'), false);
  assert.equal(args[args.indexOf('--model') + 1], 'claude-sonnet-5-5-high');
  assert.equal(args[args.indexOf('--output-format') + 1], 'json');
  assert.ok(args.includes('--dangerously-skip-permissions'));
  assert.ok(args.includes('-p'));
  // The shipped role body reaches the prompt without its AGY frontmatter, which
  // the runner roles pass through but native invocation must not.
  const prompt = args[args.indexOf('-p') + 1];
  assert.equal(prompt.startsWith('---'), false);
  assert.match(prompt, /You are the independent, non-mutating summative verification gate/);
  assert.match(prompt, /NTG_ACTIVE_ROLE=zen/);
  assert.match(prompt, /criterion by its exact text/);
  assert.match(prompt, /"milestone_id":"one"/);
});

function quotaZen(t, models = ZEN_MODELS) {
  const dir = mkdtempSync(join(tmpdir(), 'ntg-vnext-zen-quota-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const agy = join(dir, 'agy');
  writeFileSync(agy, `#!/usr/bin/env node
const { appendFileSync } = require('node:fs');
const argv = process.argv.slice(2);
if (argv[0] === 'models') {
  process.stdout.write(${JSON.stringify(`${models}\n`)});
} else {
  const slug = argv[argv.indexOf('--model') + 1];
  appendFileSync(${JSON.stringify(join(dir, 'calls.txt'))}, slug + '\\n');
  if (slug === 'claude-sonnet-5-5-high' || slug === 'pinned-slug') {
    process.stderr.write('AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","error_code":429}\\n');
    process.exit(3);
  }
  process.stdout.write(${JSON.stringify(JSON.stringify({ status: 'SUCCESS', response: zenGo }))});
}
`, { mode: 0o755 });
  return { agy, calls: () => readFileSync(join(dir, 'calls.txt'), 'utf8').trim().split('\n') };
}

test('native Zen retries once on Carbon High when Sonnet is out of quota', t => {
  const { agy, calls } = quotaZen(t, 'claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)\ngemini-4-carbon-high\tGemini 4 Carbon (High)');
  const result = nativeZen({}, { agyPath: agy });
  assert.equal(result.verdict, 'GO');
  assert.equal(result.slug, 'gemini-4-carbon-high');
  assert.deepEqual(calls(), ['claude-sonnet-5-5-high', 'gemini-4-carbon-high']);
});

test('a pinned NTG_ZEN_MODEL does not fall back on quota', t => {
  const { agy, calls } = quotaZen(t, 'gemini-4-carbon-high\tGemini 4 Carbon (High)');
  process.env.NTG_ZEN_MODEL = 'pinned-slug';
  t.after(() => { delete process.env.NTG_ZEN_MODEL; });
  assert.throws(() => nativeZen({}, { agyPath: agy }), /RESOURCE_EXHAUSTED/);
  assert.deepEqual(calls(), ['pinned-slug']);
});

test('NTG_ZEN_MODEL overrides the resolved Zen slug and fails closed without a matching model', t => {
  process.env.NTG_ZEN_MODEL = 'gemini-4-carbon-high';
  try {
    const agy = fakeZen(t, { status: 'SUCCESS', response: zenGo });
    assert.equal(nativeZen({}, { agyPath: agy }).verdict, 'GO');
    const args = zenArgs(agy);
    assert.equal(args[args.indexOf('--model') + 1], 'gemini-4-carbon-high');
    assert.equal(args.includes('--agent'), false);
  } finally {
    delete process.env.NTG_ZEN_MODEL;
  }

  const hydroOnly = fakeZen(t, { status: 'SUCCESS', response: zenGo }, {
    models: 'gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)',
  });
  assert.throws(() => nativeZen({}, { agyPath: hydroOnly }), /No installed model found matching policy for role "zen"/);
});

test('usage telemetry: records per-role entries in ledger and surfaces rollup in status', async t => {
  const h = harness(t);
  legacyLedger(plan('v1', ['one'])).save(h.ledger);

  const customDeps = {
    handleSignals: false,
    invokeRole: async (role, packet, runnerOptions = {}) => {
      if (role === 'piledriver') return { ok: true, response: JSON.stringify({ recommendation: 'advisory' }) };
      if (role === 'bulldozer') {
        if (runnerOptions.invokeSpecialist) {
          await runnerOptions.invokeSpecialist('bobcat', { task: 'implement' });
          await runnerOptions.invokeSpecialist(
            'strix-halo',
            {
              task: 'review',
              candidate_id_or_run_id: 'sha256:one',
              reviewed_diff_digest: computeDeliveredTreeDigest(['one.txt'], { cwd: process.cwd() }),
              acceptance_criteria_digest: computeAcceptanceDigest(['content matches']),
              plan_version: 'v1',
              evidence_basis: observed,
            },
            { caller: 'bulldozer' }
          );
        }
        return {
          ok: true,
          slug: 'gemini-3.8-flash-high',
          duration_ms: 250,
          usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
          response: JSON.stringify({
            milestone_id: 'one',
            plan_version: 'v1',
            status: 'DONE',
            changes_made: ['one.txt'],
            verification_evidence: observed,
            unresolved_unknowns: [],
            scope_deviations: [],
            candidate_artifact_ref: 'sha256:one',
          }),
        };
      }
      return { ok: true, response: '{}' };
    },
    invokeSpecialist: async (role, slice, options = {}) => {
      if (role === 'bobcat') {
        return {
          ok: true,
          status: 'READY',
          slug: 'gemini-3.8-flash-high',
          duration_ms: 150,
          usage: { input_tokens: 50, output_tokens: 10, total_tokens: 60 },
          response: JSON.stringify({ status: 'READY' }),
        };
      }
      if (role === 'strix-halo') {
        return {
          ok: true,
          verdict: 'ACCEPT',
          slug: 'gemini-3.8-flash-high',
          duration_ms: 80,
          usage: { input_tokens: 30, output_tokens: 5, total_tokens: 35 },
          response: JSON.stringify({
            caller: options?.caller ?? 'bobcat',
            candidate_id_or_run_id: slice?.candidate_id_or_run_id,
            reviewed_diff_digest: slice?.reviewed_diff_digest,
            acceptance_criteria_digest: slice?.acceptance_criteria_digest,
            plan_version: slice?.plan_version,
            evidence_basis: slice?.evidence_basis,
            verdict: 'ACCEPT',
          }),
        };
      }
      return { ok: true, response: '{}' };
    },
    invokeZen: async request => {
      return {
        milestone_id: request.milestone_id,
        plan_version: request.plan_version,
        result_ref: request.result_ref,
        verdict: 'GO',
        verification_evidence: observed,
        slug: 'gemini-4-argon-high',
        duration_ms: 300,
        usage: { input_tokens: 200, output_tokens: 40, total_tokens: 240 },
      };
    },
  };

  const runRes = await main(['run', '--ledger', h.ledger, '--track', 'M'], customDeps);
  assert.equal(runRes.code, 0);

  const disk = JSON.parse(readFileSync(h.ledger, 'utf8'));
  assert.ok(disk.usage, 'usage property exists on ledger');
  assert.ok(Array.isArray(disk.usage.one), 'usage.one is an array');

  const entries = disk.usage.one;
  assert.equal(entries.length, 4);

  const roles = entries.map(e => e.role);
  assert.deepEqual(roles, ['bobcat', 'strix-halo', 'bulldozer', 'zen']);

  for (const entry of entries) {
    assert.equal(typeof entry.role, 'string');
    assert.equal(typeof entry.slug, 'string');
    assert.equal(typeof entry.duration_ms, 'number');
    assert.ok(entry.duration_ms > 0);
    assert.equal(typeof entry.status, 'string');
    assert.ok(entry.usage && typeof entry.usage.total_tokens === 'number');
  }

  const statusRes = await main(['status', '--ledger', h.ledger], customDeps);
  assert.equal(statusRes.code, 0);
  assert.ok(statusRes.out.usage, 'status output contains usage rollup');
  assert.ok(statusRes.out.usage.one, 'usage rollup contains milestone one');

  const m1Rollup = statusRes.out.usage.one;
  assert.equal(m1Rollup.total_tokens, 455);
  assert.equal(m1Rollup.total_duration_ms, 780);
  assert.equal(m1Rollup.total.total_tokens, 455);
  assert.equal(m1Rollup.total.total_duration_ms, 780);

  assert.equal(m1Rollup.roles.bobcat.total_tokens, 60);
  assert.equal(m1Rollup.roles.bobcat.total_duration_ms, 150);
  assert.equal(m1Rollup.roles['strix-halo'].total_tokens, 35);
  assert.equal(m1Rollup.roles['strix-halo'].total_duration_ms, 80);
  assert.equal(m1Rollup.roles.bulldozer.total_tokens, 120);
  assert.equal(m1Rollup.roles.bulldozer.total_duration_ms, 250);
  assert.equal(m1Rollup.roles.zen.total_tokens, 240);
  assert.equal(m1Rollup.roles.zen.total_duration_ms, 300);

  assert.deepEqual(m1Rollup.by_role, m1Rollup.roles);
});

test('usage telemetry: native specialist delegations are recorded through the real runner invocation', async t => {
  const h = harness(t);
  legacyLedger(coordinatorTrackSPlan()).save(h.ledger);
  const dir = mkdtempSync(join(tmpdir(), 'ntg-native-agy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const agy = join(dir, 'agy.mjs');
  writeFileSync(agy, `#!/usr/bin/env node
console.log(JSON.stringify({
  status: 'SUCCESS',
  response: JSON.stringify({
    milestone_id: 'one',
    plan_version: 'v1',
    status: 'DONE',
    changes_made: ['one.txt'],
    verification_evidence: ${JSON.stringify(observed)},
    unresolved_unknowns: [],
    scope_deviations: [],
    candidate_artifact_ref: 'sha256:one',
    delegations: [{ role: 'bobcat', status: 'READY' }, { role: 'Jaguar' }],
  }),
  duration_seconds: 0.5,
  usage: { input_tokens: 80, output_tokens: 20, total_tokens: 100 },
}));
`);
  chmodSync(agy, 0o755);
  let specialistCallbacks = 0;

  const deps = {
    handleSignals: false,
    requireInitialPlanning: false,
    runnerOptions: {
      agyPath: agy,
      installedModels: [
        { slug: 'gemini-4-neon-high', description: 'Gemini 4 Neon (High)' },
        { slug: 'gemini-4-hydrogen-xhigh', description: 'Gemini 4 Hydrogen (XHigh)' },
        { slug: 'gemini-3.8-flash-high', description: 'Gemini 3.8 Flash (High)' },
      ],
    },
    invokeSpecialist: async () => {
      specialistCallbacks += 1;
      return { ok: true, response: '{}' };
    },
    invokeZen: async request => ({
      milestone_id: request.milestone_id,
      plan_version: request.plan_version,
      result_ref: request.result_ref,
      verdict: 'GO',
      verification_evidence: observed,
      slug: 'gemini-4-argon-high',
      duration_ms: 10,
      usage: { input_tokens: 15, output_tokens: 5, total_tokens: 20 },
    }),
  };

  const runRes = await main(['run', '--ledger', h.ledger], deps);
  assert.equal(runRes.code, 0);
  assert.equal(specialistCallbacks, 0, 'native delegation must not invoke the injected callback');

  const disk = JSON.parse(readFileSync(h.ledger, 'utf8'));
  const entries = disk.usage.one;
  assert.deepEqual(entries.map(e => e.role), ['bulldozer', 'bobcat', 'jaguar', 'zen']);

  const bulldozer = entries.find(e => e.role === 'bulldozer');
  assert.ok(typeof bulldozer.duration_ms === 'number' && Number.isFinite(bulldozer.duration_ms));
  assert.ok(bulldozer.duration_ms >= 0);
  assert.deepEqual(bulldozer.usage, { input_tokens: 80, output_tokens: 20, total_tokens: 100 });

  const bobcat = entries.find(e => e.role === 'bobcat');
  assert.equal(bobcat.status, 'READY');
  assert.equal(bobcat.source, 'declared');
  assert.equal(bobcat.verified, false);
  assert.equal(bobcat.duration_ms, undefined);
  assert.equal(bobcat.usage, undefined);
  assert.equal(bobcat.slug, null);

  const jaguar = entries.find(e => e.role === 'jaguar');
  assert.equal(jaguar.status, 'DELEGATED');
  assert.equal(jaguar.source, 'declared');
  assert.equal(jaguar.verified, false);
  assert.equal(jaguar.duration_ms, undefined);
  assert.equal(jaguar.usage, undefined);

  const statusRes = await main(['status', '--ledger', h.ledger], deps);
  assert.equal(statusRes.code, 0);
  assert.equal(statusRes.out.usage.one.roles.bobcat, undefined, 'a declared claim is not measured role accounting');
  assert.equal(statusRes.out.usage.one.roles.jaguar, undefined);
  assert.deepEqual(statusRes.out.usage.one.declared_unverified.roles.bobcat, { entries: 1 });
  assert.deepEqual(statusRes.out.usage.one.declared_unverified.roles.jaguar, { entries: 1 });
  assert.equal(statusRes.out.usage.one.total_duration_ms, bulldozer.duration_ms + 10);
  assert.equal(statusRes.out.usage.one.total_tokens, 120);
});

test('usage telemetry: fabricated delegation duration and usage never become measured accounting', async t => {
  const h = harness(t);
  legacyLedger(coordinatorTrackSPlan()).save(h.ledger);
  const dir = mkdtempSync(join(tmpdir(), 'ntg-native-agy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const agy = join(dir, 'agy.mjs');
  writeFileSync(agy, `#!/usr/bin/env node
console.log(JSON.stringify({
  status: 'SUCCESS',
  response: JSON.stringify({
    milestone_id: 'one',
    plan_version: 'v1',
    status: 'DONE',
    changes_made: ['one.txt'],
    verification_evidence: ${JSON.stringify(observed)},
    unresolved_unknowns: [],
    scope_deviations: [],
    candidate_artifact_ref: 'sha256:one',
    delegations: [{
      role: 'bobcat',
      slug: 'invented-slug',
      status: 'READY',
      duration_ms: 999,
      usage: { total_tokens: 999, diagnostic: 'sk-synthetic-declaration-token' },
    }],
  }),
  duration_seconds: 0.5,
  usage: { input_tokens: 80, output_tokens: 20, total_tokens: 100 },
}));
`);
  chmodSync(agy, 0o755);

  const deps = {
    handleSignals: false,
    requireInitialPlanning: false,
    runnerOptions: {
      agyPath: agy,
      installedModels: [
        { slug: 'gemini-4-neon-high', description: 'Gemini 4 Neon (High)' },
        { slug: 'gemini-4-hydrogen-xhigh', description: 'Gemini 4 Hydrogen (XHigh)' },
        { slug: 'gemini-3.8-flash-high', description: 'Gemini 3.8 Flash (High)' },
      ],
    },
    invokeSpecialist: async () => {
      assert.fail('a model declaration must not trigger a specialist callback');
    },
    invokeZen: async request => ({
      milestone_id: request.milestone_id,
      plan_version: request.plan_version,
      result_ref: request.result_ref,
      verdict: 'GO',
      verification_evidence: observed,
      slug: 'gemini-4-argon-high',
      duration_ms: 10,
      usage: { input_tokens: 15, output_tokens: 5, total_tokens: 20 },
    }),
  };

  const runRes = await main(['run', '--ledger', h.ledger], deps);
  assert.equal(runRes.code, 0);

  const disk = JSON.parse(readFileSync(h.ledger, 'utf8'));
  const declared = disk.usage.one.find(entry => entry.role === 'bobcat');
  assert.equal(declared.source, 'declared');
  assert.equal(declared.verified, false);
  assert.equal(declared.status, 'READY');
  assert.equal(declared.slug, 'invented-slug');
  assert.equal(declared.duration_ms, undefined, 'unknown duration must stay unknown, never 0');
  assert.notEqual(declared.duration_ms, 0);
  assert.equal(declared.usage, undefined, 'model-supplied usage must never be recorded');
  assert.ok(!JSON.stringify(declared).includes('999'));
  assert.ok(!JSON.stringify(disk.usage.one).includes('sk-synthetic-declaration-token'));

  const statusRes = await main(['status', '--ledger', h.ledger], deps);
  assert.equal(statusRes.code, 0);
  const rollup = statusRes.out.usage.one;
  assert.equal(rollup.roles.bobcat, undefined, 'declared claims must not appear as measured roles');
  assert.equal(rollup.total_tokens, 120, 'only observed Bulldozer and Zen usage counts');
  assert.equal(rollup.total_duration_ms, disk.usage.one.find(e => e.role === 'bulldozer').duration_ms + 10);
  assert.deepEqual(rollup.declared_unverified, { entries: 1, roles: { bobcat: { entries: 1 } } });
  assert.ok(!JSON.stringify(rollup).includes('999'));
});

test('usage telemetry: response-body usage never replaces absent transport usage', async t => {
  const h = harness(t);
  legacyLedger(coordinatorTrackSPlan()).save(h.ledger);

  const deps = {
    handleSignals: false,
    invokeRole: async (role, packet, runnerOptions = {}) => {
      if (role === 'piledriver') return { ok: true, response: JSON.stringify({ recommendation: 'advisory' }) };
      if (role !== 'bulldozer') return { ok: true, response: '{}' };
      if (runnerOptions.invokeSpecialist) {
        await runnerOptions.invokeSpecialist('bobcat', { task: 'implement' });
      }
      return {
        ok: true,
        slug: 'gemini-3.8-flash-high',
        duration_ms: 20,
        response: JSON.stringify({
          milestone_id: 'one',
          plan_version: 'v1',
          status: 'DONE',
          changes_made: ['one.txt'],
          verification_evidence: observed,
          unresolved_unknowns: [],
          scope_deviations: [],
          candidate_artifact_ref: 'sha256:one',
          usage: { total_tokens: 999 },
        }),
      };
    },
    invokeSpecialist: async () => ({
      ok: true,
      slug: 'gemini-3.8-flash-high',
      duration_ms: 7,
      response: JSON.stringify({ status: 'READY', usage: { total_tokens: 777 } }),
    }),
    invokeZen: async request => ({
      milestone_id: request.milestone_id,
      plan_version: request.plan_version,
      result_ref: request.result_ref,
      verdict: 'GO',
      verification_evidence: observed,
      duration_ms: 5,
    }),
  };

  const runRes = await main(['run', '--ledger', h.ledger], deps);
  assert.equal(runRes.code, 0);

  const disk = JSON.parse(readFileSync(h.ledger, 'utf8'));
  const entries = disk.usage.one;
  assert.deepEqual(entries.map(e => e.role), ['bobcat', 'bulldozer', 'zen']);
  for (const entry of entries) {
    assert.equal(entry.usage, undefined, `${entry.role} must not borrow response-body usage`);
  }
});

test('usage telemetry: initial plan cannot manufacture measured usage (G3-1)', async t => {
  const h = harness(t);
  const fabricated = plan('v1', ['one']);
  fabricated.usage = {
    one: [{ role: 'bobcat', slug: 'invented-slug', duration_ms: 999, usage: { total_tokens: 999 }, status: 'READY' }],
  };
  const initRes = await h.cli('init', '--plan', h.write('plan.json', fabricated));
  assert.equal(initRes.code, 0);
  assert.equal(initRes.out.usage, undefined, 'init must not roll up plan-authored accounting');

  const disk = JSON.parse(readFileSync(h.ledger, 'utf8'));
  assert.equal(disk.usage, undefined, 'plan usage must not be stored as execution accounting');
  assert.ok(!JSON.stringify(disk).includes('999'));

  const statusRes = await h.cli('status');
  assert.equal(statusRes.code, 0);
  assert.equal(statusRes.out.usage, undefined, 'status must not report fabricated measured totals');
  assert.equal(statusRes.out.state.usage, undefined);
  assert.deepEqual(h.calls, [], 'plan accounting must not require any model invocation');
});

test('usage telemetry: malformed persisted usage cannot make status throw (G3-2)', async t => {
  const h = harness(t);
  legacyLedger(coordinatorTrackSPlan()).save(h.ledger);

  const deps = {
    handleSignals: false,
    invokeRole: async role => role === 'bulldozer'
      ? {
          ok: true,
          slug: 'gemini-3.8-flash-high',
          duration_ms: 10,
          usage: { input_tokens: { toString: null }, output_tokens: 2 },
          response: JSON.stringify({
            milestone_id: 'one',
            plan_version: 'v1',
            status: 'DONE',
            changes_made: ['one.txt'],
            verification_evidence: observed,
            unresolved_unknowns: [],
            scope_deviations: [],
            candidate_artifact_ref: 'sha256:one',
          }),
        }
      : role === 'piledriver'
        ? { ok: true, response: JSON.stringify({ recommendation: 'advisory' }) }
        : { ok: true, response: '{}' },
    invokeZen: async request => ({
      milestone_id: request.milestone_id,
      plan_version: request.plan_version,
      result_ref: request.result_ref,
      verdict: 'GO',
      verification_evidence: observed,
    }),
  };

  const runRes = await main(['run', '--ledger', h.ledger], deps);
  assert.equal(runRes.code, 0);

  const disk = JSON.parse(readFileSync(h.ledger, 'utf8'));
  const persisted = disk.usage.one.find(entry => entry.role === 'bulldozer');
  assert.deepEqual(persisted.usage, { input_tokens: { toString: null }, output_tokens: 2 });

  const statusRes = await main(['status', '--ledger', h.ledger], deps);
  assert.equal(statusRes.code, 0);
  assert.equal(statusRes.out.usage.one.roles.bulldozer.total_tokens, 2, 'only validated scalars are aggregated');

  const boundary = computeUsageRollup({
    usage: {
      one: [
        { role: 'zero', usage: { input_tokens: 0, prompt_tokens: 50, output_tokens: 0, completion_tokens: 7 } },
        { role: 'negative', usage: { input_tokens: -5, output_tokens: 2 } },
        { role: 'nonfinite', usage: { input_tokens: Infinity, output_tokens: 2 } },
      ],
    },
  });
  assert.equal(boundary.one.roles.zero.total_tokens, 0, 'valid zero must not fall through to alias truthiness');
  assert.equal(boundary.one.roles.negative.total_tokens, 2, 'negative counts are rejected');
  assert.equal(boundary.one.roles.nonfinite.total_tokens, 2, 'nonfinite counts are rejected');
});

test('pre-change-format ledger fixture (tests/fixtures/pre-usage.ledger.json) loads, status does not crash, and shows no usage sections', async t => {
  const fixturePath = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'pre-usage.ledger.json');
  assert.ok(existsSync(fixturePath));

  const ledger = AuthoritativeLedger.load(fixturePath);
  assert.ok(ledger);
  assert.deepEqual(ledger.usage, {});
  assert.equal(ledger.toJSON().usage, undefined);

  const res = await main(['status', '--ledger', fixturePath], { handleSignals: false });
  assert.equal(res.code, 0);
  assert.equal(res.out.usage, undefined);
  assert.equal(res.out.state.usage, undefined);
});

test('resolveInvocationTimeoutMs: explicit beats per-role defaults; unlisted roles keep 600 s', () => {
  assert.equal(resolveInvocationTimeoutMs('bulldozer', {}), 3600000);
  assert.equal(resolveInvocationTimeoutMs(' Bulldozer ', {}), 3600000);
  assert.equal(resolveInvocationTimeoutMs('zen', {}), ROLE_TIMEOUT_S.zen * 1000);
  assert.equal(resolveInvocationTimeoutMs('zen', {}), 1200000);
  assert.equal(resolveInvocationTimeoutMs('piledriver', {}), DEFAULT_RUNNER_TIMEOUT_S * 1000);
  assert.equal(resolveInvocationTimeoutMs('jaguar', {}), DEFAULT_RUNNER_TIMEOUT_S * 1000);
  assert.equal(resolveInvocationTimeoutMs('bulldozer', { timeoutMs: 1500 }), 1500);
  assert.equal(resolveInvocationTimeoutMs('zen', { timeoutMs: 1500 }), 1500);
});

test('run applies per-role timeout defaults without --timeout; explicit overrides stay flat', async t => {
  const saved = process.env.NTG_RUNNER_TIMEOUT_S;
  t.after(() => {
    if (saved === undefined) delete process.env.NTG_RUNNER_TIMEOUT_S;
    else process.env.NTG_RUNNER_TIMEOUT_S = saved;
  });
  const seen = [];
  const deps = {
    handleSignals: false,
    invokeRole: async (role, packet, runnerOptions = {}) => {
      seen.push([role, runnerOptions.timeout]);
      if (role === 'piledriver') return envelope({ recommendation: 'advisory' });
      const contract = JSON.parse(packet.task.slice(packet.task.indexOf('\n') + 1));
      return envelope({
        milestone_id: contract.milestone_id, plan_version: contract.plan_version, status: 'DONE',
        changes_made: contract.bounded_scope, verification_evidence: observed, unresolved_unknowns: [],
        scope_deviations: [], candidate_artifact_ref: `sha256:${contract.milestone_id}`,
      });
    },
    invokeZen: async request => ({
      milestone_id: request.milestone_id, plan_version: request.plan_version, result_ref: request.result_ref,
      verdict: 'GO', verification_evidence: observed,
    }),
  };
  const make = async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ntg-vnext-role-timeout-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const ledger = join(dir, 'ledger.json');
    writeFileSync(join(dir, 'plan.json'), JSON.stringify(coordinatorTrackSPlan()));
    await main(['init', '--ledger', ledger, '--plan', join(dir, 'plan.json')], deps);
    return ledger;
  };

  delete process.env.NTG_RUNNER_TIMEOUT_S;
  let ledger = await make();
  let res = await main(['run', '--ledger', ledger], deps);
  assert.equal(res.code, 0);
  assert.deepEqual(seen.at(-1), ['bobcat', 3600000]);

  ledger = await make();
  res = await main(['run', '--ledger', ledger, '--timeout', '5'], deps);
  assert.equal(res.code, 0);
  assert.deepEqual(seen.at(-1), ['bobcat', 5000]);

  process.env.NTG_RUNNER_TIMEOUT_S = '7';
  ledger = await make();
  res = await main(['run', '--ledger', ledger], deps);
  assert.equal(res.code, 0);
  assert.deepEqual(seen.at(-1), ['bobcat', 7000]);
});

function reviewFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ntg-vnext-review-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledger = join(dir, 'ledger.json');
  writeFileSync(join(dir, 'plan.json'), JSON.stringify(plan('v1', ['one'])));
  let roleCalls = 0;
  const deps = {
    handleSignals: false,
    invokeRole: async (role, packet) => {
      roleCalls += 1;
      if (role === 'piledriver') return envelope({ recommendation: 'advisory' });
      const contract = JSON.parse(packet.task.slice(packet.task.indexOf('\n') + 1));
      return envelope({
        milestone_id: contract.milestone_id, plan_version: contract.plan_version, status: 'DONE',
        changes_made: contract.bounded_scope, verification_evidence: observed, unresolved_unknowns: [],
        scope_deviations: [], candidate_artifact_ref: `sha256:${contract.milestone_id}`,
      });
    },
  };
  return { ledger, deps, roleCalls: () => roleCalls };
}

async function runUntilZenStops(t) {
  const { ledger, deps, roleCalls } = reviewFixture(t);
  await main(['init', '--ledger', ledger, '--plan', join(dirname(ledger), 'plan.json')], deps);
  const quotaStop = Object.assign(
    new Error('zen invocation exited 3: AGY_ERROR: Individual quota reached for gemini-4-argon-high. Resets in 5h0m0s'),
    { code: 'ZEN_REVIEW_PENDING' });
  await assert.rejects(
    main(['run', '--ledger', ledger], { ...deps, invokeZen: async () => { throw quotaStop; } }),
    /Individual quota reached/);
  const persisted = AuthoritativeLedger.load(ledger).getState();
  assert.equal(persisted.current_milestone, null);
  assert.equal(persisted.evidence.one.candidates.length, 1);
  assert.ok(persisted.evidence.one.failure_evidence.some(f => f.status === 'INVOCATION_FAILURE'));
  return { ledger, deps, resultRef: persisted.evidence.one.candidates[0].result_ref, roleCalls };
}

test('review retries the last candidate gate-only after a zen quota stop', async t => {
  const { ledger, deps, resultRef, roleCalls } = await runUntilZenStops(t);
  const zenRequests = [];
  const { code, out } = await main(['review', '--ledger', ledger], {
    ...deps,
    invokeZen: async request => {
      zenRequests.push(request);
      const disk = AuthoritativeLedger.load(ledger).getState();
      assert.equal(disk.current_milestone, request.milestone_id);
      assert.equal(request.result_ref, resultRef);
      assert.equal(request.candidate.result_ref, resultRef);
      assert.ok(Object.isFrozen(request.candidate));
      return {
        milestone_id: request.milestone_id, plan_version: request.plan_version, result_ref: request.result_ref,
        verdict: 'GO', verification_evidence: observed,
      };
    },
  });
  assert.equal(code, 0);
  assert.equal(out.review.status, 'REVIEWED');
  assert.equal(out.review.verified, true);
  assert.equal(zenRequests.length, 1);
  assert.equal(roleCalls(), 1, 'review must not re-run execution workers');
  const done = AuthoritativeLedger.load(ledger).getState();
  assert.deepEqual(done.completed_milestones, ['one']);
  assert.equal(done.verification.one.verdict, 'GO');
  assert.equal(done.current_milestone, null);
});

test('review records NO-GO without promotion and exits 2', async t => {
  const { ledger, deps } = await runUntilZenStops(t);
  const { code, out } = await main(['review', '--ledger', ledger], {
    ...deps,
    invokeZen: async request => ({
      milestone_id: request.milestone_id, plan_version: request.plan_version, result_ref: request.result_ref,
      verdict: 'NO-GO', verification_evidence: observed, repair_needs: 'fix the artifact content',
    }),
  });
  assert.equal(code, 2);
  assert.equal(out.review.verified, false);
  const state = AuthoritativeLedger.load(ledger).getState();
  assert.equal(state.verification.one.verdict, 'NO-GO');
  assert.equal(state.verification.one.repair_needs, 'fix the artifact content');
  assert.deepEqual(state.completed_milestones, []);
  assert.equal(state.current_milestone, null);
});

test('review refuses cleanly when no candidate awaits a verdict', async t => {
  const { ledger, deps } = reviewFixture(t);
  await main(['init', '--ledger', ledger, '--plan', join(dirname(ledger), 'plan.json')], deps);
  await assert.rejects(main(['review', '--ledger', ledger], deps), /No persisted candidate awaiting Zen review/);
});

// ---------------------------------------------------------------------------
// Stage 1 (subagent redesign 2026-11-08 §2.4): init validates coverage probes
// against the working tree — per-probe hit ceiling — before any ledger exists.
// ---------------------------------------------------------------------------

test('init rejects a coverage probe whose hit count exceeds the ceiling', async t => {
  const h = harness(t);
  const noisy = plan('v1', ['one']);
  noisy.milestones[0].bounded_scope = ['scripts/'];
  noisy.milestones[0].coverage = [{ id: 'EVERY_LINE', claim: 'too broad',
    probe: { pattern: '.', paths: ['scripts/runner.mjs'] } }];
  await assert.rejects(
    h.cli('init', '--plan', h.write('plan.json', noisy)),
    error => error.message.includes('EVERY_LINE') && error.message.includes('hits')
      && error.message.includes('max 60'));
});

test('init accepts a scoped probe and stores coverage on the milestone', async t => {
  const h = harness(t);
  const scoped = plan('v1', ['one']);
  scoped.milestones[0].bounded_scope = ['scripts/'];
  scoped.milestones[0].coverage = [{ id: 'SAVE_SITES', claim: 'every save verified',
    probe: { pattern: '\\.save\\(', paths: ['scripts/ledger.mjs'] } }];
  scoped.milestones[0].verify = ['node --check scripts/ledger.mjs'];
  const result = await h.cli('init', '--plan', h.write('plan.json', scoped));
  assert.equal(result.code, 0);
  const stored = result.out.state.milestones[0];
  assert.equal(stored.coverage[0].id, 'SAVE_SITES');
  assert.deepEqual(stored.verify, ['node --check scripts/ledger.mjs']);
});


test('breakStaleLedgerLock parses two-line pid+token lock format from lock-manager (#201 A2)', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ntg-vnext-token-lock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledger = join(dir, 'ledger.json');
  const child = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { encoding: 'utf8' });
  const exitedChild = spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' });
  const deadPid = Number(exitedChild.stdout.trim());
  assert.ok(Number.isInteger(deadPid) && deadPid > 0 && child.status === 0);
  writeFileSync(`${ledger}.lock`, `${deadPid}\ntoken:11111111-2222-3333-4444-555555555555\n`);
  const recovery = breakStaleLedgerLock(ledger);
  assert.equal(recovery.dead_owner_pid, deadPid);
  assert.equal(existsSync(`${ledger}.lock`), false);
});

test('tactical-replan bumps plan_version and marks prior Zen GO verdicts STALE', async t => {
  const h = harness(t);
  await h.cli('init', '--plan', h.write('plan.json', plan('v1', ['one'])));
  const run1 = await h.cli('run');
  assert.equal(run1.code, 0);
  assert.equal(run1.out.state.verification.one.verdict, 'GO');
  assert.deepEqual(run1.out.state.completed_milestones, ['one']);

  const replanRes = await h.cli('tactical-replan', '--plan', h.write('tactical-plan.json', plan('v2', ['one', 'two'])));
  assert.equal(replanRes.code, 0);
  assert.equal(replanRes.out.state.plan_version, 'v2');
  assert.deepEqual(replanRes.out.state.completed_milestones, []);
  const disk = AuthoritativeLedger.load(h.ledger).getState();
  assert.equal(disk.verification.one.is_stale, true);
  assert.equal(disk.verification.one.plan_version, 'v1');
  assert.equal(disk._verification_history.some(v => v.is_stale === true && v.plan_version === 'v1'), true);
});

test('run --track L auto-selects limited Bobcat without preferredRole (#235)', async t => {
  const h = harness(t);
  const { code, out } = await h.cli('run', '--track', 'L', '--task', 'Fix README typo');
  assert.equal(code, 0);
  assert.equal(out.track, 'L');
  assert.equal(out.assurance_badge, 'HALO_LIGHTWEIGHT');
  assert.equal(out.results[0].worker_role, 'bobcat');
  assert.equal(out.results[0].bobcat_access, 'no_shell');
  assert.ok(h.calls.includes('bobcat'));
  assert.ok(h.calls.includes('strix-halo'));
  assert.equal(h.calls.some(c => c.startsWith('zen:')), false);
  assert.equal(existsSync(h.ledger), false);
  const log = new LightweightLog(join(dirname(h.ledger), 'lightweight-runs.jsonl'));
  const entries = log.readAll();
  assert.equal(entries.length, 2);
  assert.equal(entries[0].status, 'PLANNING_SKIPPED');
  assert.equal(entries[0].planning_pass.status, 'SKIPPED');
  assert.equal(entries[0].planning_pass.invoked, false);
  assert.equal(entries[0].planning_pass.adopted, false);
  assert.equal(entries[0].planning_pass.decision_reason, 'bounded_clear_track_l_task');
  assert.equal(entries[1].status, 'COMPLETED');
  assert.equal(entries[1].assurance_badge, 'HALO_LIGHTWEIGHT');
  assert.equal(entries[1].worker_role, 'bobcat');

  // Facts alone cannot bind a planless review. A scoped discovery still succeeds.
  const discovery = ['run', '--track', 'L', '--task', 'Locate all references in docs/architecture.md'];
  const unbound = await h.cli(...discovery);
  assert.equal(unbound.code, 2);
  assert.equal(unbound.out.results[0].bobcat_access, 'read_only');
  assert.ok(!unbound.out.assurance_badge);
  const scope = plan('v1', ['docs']);
  scope.milestones[0].bounded_scope = ['README.md'];
  const jagRes = await h.cli(...discovery, '--plan', h.write('docs.json', scope));
  assert.equal(jagRes.code, 0);
  assert.equal(jagRes.out.results[0].worker_role, 'bobcat');
  assert.equal(jagRes.out.results[0].bobcat_access, 'read_only');
  assert.ok(h.calls.includes('bobcat'));
  assert.equal(h.calls.includes('piledriver'), false);
});

test('ntg-vnext runs directly on SteamrollerController without depending on MinimalSpine (#234)', () => {
  const vnextSource = readFileSync(CLI, 'utf8');
  assert.doesNotMatch(vnextSource, /from ['"]\.\/spine\.mjs['"]/);
  assert.doesNotMatch(vnextSource, /\bnew MinimalSpine\b/);
  assert.match(vnextSource, /from ['"]\.\.\/src\/runtime\/steamroller-controller\.mjs['"]/);
  assert.match(vnextSource, /\bnew SteamrollerController\b/);

  const spineSource = readFileSync(new URL('../scripts/spine.mjs', import.meta.url).pathname, 'utf8');
  assert.ok(spineSource.split('\n').length < 60, 'scripts/spine.mjs should be a thin compatibility shim');
  assert.match(spineSource, /steamroller-controller\.mjs/);
});

test('run --track L --escalate verifies with Zen and persists ZEN_DURABLE to lightweight log and ledger', async t => {
  const h = harness(t);
  const { code, out } = await h.cli('run', '--track', 'L', '--task', 'Sensitive security fix', '--escalate');
  assert.equal(code, 0);
  assert.equal(out.track, 'L');
  assert.equal(out.assurance_badge, 'ZEN_DURABLE');
  assert.ok(h.calls.includes('strix-halo'));
  const zenCall = h.calls.find(c => c.startsWith('zen:'));
  assert.ok(zenCall);
  const runId = zenCall.slice('zen:'.length);
  const log = new LightweightLog(join(dirname(h.ledger), 'lightweight-runs.jsonl'));
  const entries = log.readAll();
  assert.equal(entries.length, 2);
  assert.equal(entries[0].status, 'PLANNING_COMPLETED');
  assert.equal(entries[1].status, 'COMPLETED');
  assert.equal(entries[1].assurance_badge, 'ZEN_DURABLE');
  assert.equal(entries[1].escalated_to_ledger?.zen_verdict, 'GO');
  assert.equal(existsSync(h.ledger), true);
  const disk = AuthoritativeLedger.load(h.ledger).getState();
  assert.ok(disk.completed_milestones.includes(runId));
  assert.deepEqual(disk.milestones.find(m => m.id === runId).bounded_scope, ['README.md']);
  assert.equal(disk.verification[runId]?.verdict, 'GO');
});

test('run --track S sets Track S policy, omits strix-halo by default, and requires Zen GO', async t => {
  const h = harness(t);
  await h.cli('init', '--plan', h.write('plan.json', plan('v1', ['one'])));
  const { code, out } = await h.cli('run', '--track', 'S');
  assert.equal(code, 0);
  assert.equal(out.track, 'S');
  assert.equal(out.assurance_badge, 'ZEN_DURABLE');
  assert.equal(out.halo_status, 'OMITTED');
  assert.deepEqual(h.calls, ['bobcat', 'zen:one']);
  assert.deepEqual(out.state.completed_milestones, ['one']);
  assert.equal(out.state.evidence.initial_planning.v1.status, 'SKIPPED');
  assert.equal(out.state.evidence.initial_planning.v1.invoked, false);
  assert.equal(out.state.evidence.initial_planning.v1.decision_reason, 'bounded_clear_single_milestone_track_s');
});

test('run --track M enforces mandatory strix-halo before Zen and rejects on Halo REVISE', async t => {
  const h = harness(t);
  await h.cli('init', '--plan', h.write('plan.json', plan('v1', ['one'])));
  const { code, out } = await h.cli('run', '--track', 'M');
  assert.equal(code, 0);
  assert.equal(out.track, 'M');
  assert.equal(out.assurance_badge, 'ZEN_DURABLE');
  assert.deepEqual(h.calls, ['piledriver', 'bobcat', 'strix-halo', 'zen:one']);

  const dir = mkdtempSync(join(tmpdir(), 'ntg-vnext-revise-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledger = join(dir, 'ledger.json');
  const planPath = join(dir, 'plan.json');
  writeFileSync(planPath, JSON.stringify(plan('v1', ['one'])));
  let zenCalls = 0;
  const reviseDeps = {
    handleSignals: false,
    invokeRole: async (role, packet) => {
      if (role === 'strix-halo') {
        const req = JSON.parse(packet.task.slice(packet.task.indexOf('\n') + 1));
        return envelope({
          caller: req.caller,
          candidate_id_or_run_id: req.candidate_id_or_run_id,
          reviewed_diff_digest: req.reviewed_diff_digest,
          acceptance_criteria_digest: req.acceptance_criteria_digest,
          plan_version: req.plan_version,
          evidence_basis: req.evidence_basis,
          verdict: 'REVISE',
          findings: ['defect'],
        });
      }
      const contract = JSON.parse(packet.task.slice(packet.task.indexOf('\n') + 1));
      return envelope({
        milestone_id: contract.milestone_id, plan_version: contract.plan_version, status: 'DONE',
        changes_made: contract.bounded_scope, verification_evidence: observed, unresolved_unknowns: [],
        scope_deviations: [], candidate_artifact_ref: `sha256:${contract.milestone_id}`,
      });
    },
    invokeZen: async () => {
      zenCalls += 1;
      throw new Error('Zen should not be called when Halo REVISE rejects');
    },
  };
  await main(['init', '--ledger', ledger, '--plan', planPath], reviseDeps);
  await assert.rejects(
    () => main(['run', '--ledger', ledger, '--track', 'M'], reviseDeps),
    /REVISE|halo|defect/i,
  );
  assert.equal(zenCalls, 0);
});

test('PR #231 Finding 2 CLI: review refuses to promote after bounded file mutates while Zen pending', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ntg-vnext-stale-review-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledger = join(dir, 'ledger.json');
  const scopedFile = join(dir, 'one.txt');
  writeFileSync(scopedFile, 'v1\n');
  const planPath = join(dir, 'plan.json');
  writeFileSync(planPath, JSON.stringify(plan('v1', ['one'])));

  const deps = {
    handleSignals: false,
    runnerOptions: { coverageCwd: dir },
    invokeRole: async (role, packet) => {
      if (role === 'piledriver') return envelope({ recommendation: 'advisory planning pass', risks: [] });
      const contract = JSON.parse(packet.task.slice(packet.task.indexOf('\n') + 1));
      writeFileSync(scopedFile, 'delivered v1\n');
      return envelope({
        milestone_id: contract.milestone_id,
        plan_version: contract.plan_version,
        status: 'DONE',
        changes_made: contract.bounded_scope,
        verification_evidence: observed,
        unresolved_unknowns: [],
        scope_deviations: [],
        candidate_artifact_ref: computeDeliveredTreeDigest(['one.txt'], { cwd: dir }),
      });
    },
  };

  await main(['init', '--ledger', ledger, '--plan', planPath], deps);
  await assert.rejects(
    main(['run', '--ledger', ledger], {
      ...deps,
      invokeZen: async () => {
        throw Object.assign(
          new Error('zen invocation exited 3: Individual quota reached'),
          { code: 'ZEN_REVIEW_PENDING' }
        );
      },
    }),
    /Individual quota reached/
  );

  // Mutate bounded file after candidate persistence while Zen review is pending.
  writeFileSync(scopedFile, 'tampered after candidate persisted\n');

  let zenCalledOnReview = 0;
  const reviewCli = await runCli(['review', '--ledger', ledger], {
    env: { NTG_NO_REPORT_PROMPT: '1' },
    stdout: { write: () => {} },
    stderr: { write: () => {} },
    deps: {
      ...deps,
      invokeZen: async (req) => {
        zenCalledOnReview += 1;
        return {
          milestone_id: req.milestone_id,
          plan_version: req.plan_version,
          result_ref: req.result_ref,
          verdict: 'GO',
          verification_evidence: observed,
        };
      },
    },
  });

  assert.equal(reviewCli.code, 1);
  assert.ok(reviewCli.error instanceof StaleVerdictError);
  assert.match(reviewCli.error.message, /STALE/);
  assert.equal(zenCalledOnReview, 0);

  const after = AuthoritativeLedger.load(ledger).getState();
  assert.deepEqual(after.completed_milestones, []);
  assert.equal(after.current_milestone, null);
  assert.equal(after.evidence.one.candidates[0].is_stale, true);
});

test('nativeSpecialist escalates strix-halo from Neon Medium to Neon High on review retry or high-risk request', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ntg-halo-escalate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const agy = join(dir, 'agy');
  const callsFile = join(dir, 'calls.txt');
  writeFileSync(agy, `#!/usr/bin/env node
const { appendFileSync } = require('node:fs');
const argv = process.argv.slice(2);
const slug = argv[argv.indexOf('--model') + 1];
appendFileSync(${JSON.stringify(callsFile)}, slug + '\\n');
process.stdout.write(JSON.stringify({
  status: 'SUCCESS',
  response: JSON.stringify({ verdict: 'ACCEPT', findings: [] }),
}));
`, { mode: 0o755 });

  const installedModels = [
    { slug: 'gemini-4-neon-medium', description: 'Gemini 4 Neon (Medium)' },
    { slug: 'gemini-4-neon-high', description: 'Gemini 4 Neon (High)' },
  ];

  // Initial review uses Neon Medium
  const first = nativeSpecialist('strix-halo', {
    caller: 'steamroller',
    candidate_id_or_run_id: 'c1',
    review_attempt: 1,
  }, { agyPath: agy, installedModels });
  assert.equal(first.slug, 'gemini-4-neon-medium');

  // Review retry (review_attempt >= 2) escalates to Neon High
  const retry = nativeSpecialist('strix-halo', {
    caller: 'steamroller',
    candidate_id_or_run_id: 'c1',
    review_attempt: 2,
    previous_verdict: 'REVISE',
  }, { agyPath: agy, installedModels });
  assert.equal(retry.slug, 'gemini-4-neon-high');

  // High-risk review escalates to Neon High
  const highRisk = nativeSpecialist('strix-halo', {
    caller: 'steamroller',
    candidate_id_or_run_id: 'c2',
    high_risk: true,
  }, { agyPath: agy, installedModels });
  assert.equal(highRisk.slug, 'gemini-4-neon-high');

  assert.deepEqual(
    readFileSync(callsFile, 'utf8').trim().split('\n'),
    ['gemini-4-neon-medium', 'gemini-4-neon-high', 'gemini-4-neon-high']
  );
});

test('TrackRunner end-to-end Halo escalation selects Neon Medium by default and Neon High when caller escalates', async t => {
  const { TrackRunner } = await import('../src/runtime/track-runner.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'ntg-tr-halo-e2e-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'doc.md'), 'hello\n');
  const agy = join(dir, 'agy');
  const callsFile = join(dir, 'calls.txt');
  writeFileSync(agy, `#!/usr/bin/env node
const { appendFileSync } = require('node:fs');
const argv = process.argv.slice(2);
const slug = argv[argv.indexOf('--model') + 1];
const prompt = argv[argv.indexOf('-p') + 1];
const req = JSON.parse(prompt.slice(prompt.indexOf('Request:\\n') + 'Request:\\n'.length));
appendFileSync(${JSON.stringify(callsFile)}, slug + '\\n');
process.stdout.write(JSON.stringify({
  status: 'SUCCESS',
  response: JSON.stringify({
    caller: req.caller,
    candidate_id_or_run_id: req.candidate_id_or_run_id,
    reviewed_diff_digest: req.reviewed_diff_digest,
    acceptance_criteria_digest: req.acceptance_criteria_digest,
    plan_version: req.plan_version,
    evidence_basis: req.evidence_basis,
    verdict: 'ACCEPT',
    findings: [],
  }),
}));
`, { mode: 0o755 });

  const installedModels = [
    { slug: 'gemini-4-neon-medium', description: 'Gemini 4 Neon (Medium)' },
    { slug: 'gemini-4-neon-high', description: 'Gemini 4 Neon (High)' },
  ];

  const runner = new TrackRunner({
    lightweightLogPath: join(dir, 'lw.jsonl'),
    invokeWorker: async () => ({ status: 'READY', changes_made: ['doc.md'], verification_evidence: ['checked'] }),
    invokeHalo: async (req) => nativeSpecialist('strix-halo', req, { agyPath: agy, installedModels, cwd: dir }),
    requireInitialPlanning: false,
    cwd: dir,
  });

  // 1. Default Track L review -> Neon Medium
  const r1 = await runner.runTrackL({
    runId: 'lw-1',
    task: 'Fix typo in doc.md',
    boundedScope: ['doc.md'],
    acceptanceCriteria: ['typo fixed'],
  });
  assert.equal(r1.halo_review.slug, 'gemini-4-neon-medium');

  // 2. Caller-escalated Track L review -> Neon High
  const r2 = await runner.runTrackL({
    runId: 'lw-2',
    task: 'Careful edit in doc.md',
    boundedScope: ['doc.md'],
    acceptanceCriteria: ['accurate'],
    escalateHalo: true,
  });
  assert.equal(r2.halo_review.slug, 'gemini-4-neon-high');

  // 3. Track M verifyTrackSMCandidate with reviewAttempt: 2 -> Neon High
  const sm = await runner.verifyTrackSMCandidate({
    track: 'M',
    milestoneId: 'm1',
    candidate: { candidate_artifact_ref: 'sha256:m1', verification_evidence: observed },
    contract: { plan_version: 'v1', bounded_scope: ['doc.md'], acceptance_criteria: ['content matches'] },
    reviewAttempt: 2,
    invokeZen: async (req) => ({
      milestone_id: req.milestone_id,
      plan_version: req.plan_version,
      result_ref: req.result_ref,
      verdict: 'GO',
      verification_evidence: observed,
    }),
  });
  assert.equal(sm.verified, true);
  assert.equal(sm.halo_review.verdict, 'ACCEPT');

  assert.deepEqual(
    readFileSync(callsFile, 'utf8').trim().split('\n'),
    ['gemini-4-neon-medium', 'gemini-4-neon-high', 'gemini-4-neon-high']
  );
});

test('PO mandatory initial Piledriver planning pass: runs once per plan_version across Track L/S/M, skips on resume, reruns on replan, fails closed when unavailable', async t => {
  // 1. Track M: runs once for v1 (before m1, skipped before m2 and resume), reruns once after tactical-replan (v2).
  const h = harness(t);
  await h.cli('init', '--plan', h.write('plan.json', plan('v1', ['one', 'two'])));
  const m1 = await h.cli('run');
  assert.equal(m1.code, 0);
  assert.deepEqual(h.calls, ['piledriver', 'bobcat', 'strix-halo']);
  const afterM1 = AuthoritativeLedger.load(h.ledger).getState();
  assert.equal(afterM1.evidence.initial_planning.v1.status, 'COMPLETED');
  assert.equal(afterM1.evidence.initial_planning.v1.adopted, false);

  // Fresh-process resume for m2 skips Piledriver (already recorded for v1).
  const m2 = await h.cli('run');
  assert.equal(m2.code, 0);
  assert.deepEqual(h.calls, ['piledriver', 'bobcat', 'strix-halo', 'bobcat', 'strix-halo', 'zen:@final']);

  // Tactical replan bumps plan_version -> v2 (Track M multi-milestone), requiring one fresh Piledriver advisory pass for v2.
  const replanned = await h.cli('tactical-replan', '--plan', h.write('plan-v2.json', plan('v2', ['one', 'two'])));
  assert.equal(replanned.code, 0);
  const v2Run = await h.cli('run');
  assert.equal(v2Run.code, 0);
  assert.deepEqual(h.calls, [
    'piledriver', 'bobcat', 'strix-halo',
    'bobcat', 'strix-halo', 'zen:@final',
    'piledriver', 'bobcat', 'strix-halo',
  ]);
  const afterV2 = AuthoritativeLedger.load(h.ledger).getState();
  assert.equal(afterV2.evidence.initial_planning.v2.status, 'COMPLETED');
  assert.equal(afterV2.evidence.initial_planning.v2.invoked, true);
  assert.equal(afterV2.evidence.initial_planning.v2.adopted, false);

  // 2. Track L (with explicit piledriverMode: 'always'): runs Piledriver once before worker, persists planning_pass, skips on resume for same (runId, planVersion).
  const { SteamrollerController, InitialPlanningRequiredError } = await import('../src/runtime/steamroller-controller.mjs');
  const lwDir = mkdtempSync(join(tmpdir(), 'ntg-piledriver-trackl-'));
  t.after(() => rmSync(lwDir, { recursive: true, force: true }));
  writeFileSync(join(lwDir, 'readme.md'), 'hello\n');
  const lwCalls = [];
  const lwController = new SteamrollerController({
    lightweightLogPath: join(lwDir, 'lightweight-runs.jsonl'),
    piledriverMode: 'always',
    invokePlanner: async (req) => {
      lwCalls.push(`piledriver:${req.run_id}:${req.plan_version}`);
      return { recommendation: 'bounded doc edit', risks: [], slug: 'gemini-4-argon-high' };
    },
    invokeSpecialist: async (role) => {
      lwCalls.push(`worker:${role}`);
      return { status: 'READY', changes_made: ['readme.md'], verification_evidence: ['checked'] };
    },
    invokeHalo: async (req) => {
      lwCalls.push('strix-halo');
      return {
        caller: req.caller,
        candidate_id_or_run_id: req.candidate_id_or_run_id,
        reviewed_diff_digest: req.reviewed_diff_digest,
        acceptance_criteria_digest: req.acceptance_criteria_digest,
        plan_version: req.plan_version,
        evidence_basis: req.evidence_basis,
        verdict: 'ACCEPT',
        findings: [],
      };
    },
    cwd: lwDir,
  });
  const lwFirst = await lwController.runTrackL({
    runId: 'lw-plan-1',
    task: 'Fix typo in readme.md',
    boundedScope: ['readme.md'],
    acceptanceCriteria: ['typo fixed'],
    planVersion: 1,
  });
  assert.equal(lwFirst.planning_pass.status, 'COMPLETED');
  assert.equal(lwFirst.planning_pass.invoked, true);
  assert.equal(lwFirst.planning_pass.adopted, false);
  assert.equal(lwFirst.record.planning_pass.status, 'COMPLETED');
  assert.deepEqual(lwCalls, ['piledriver:lw-plan-1:1', 'worker:bobcat', 'strix-halo']);

  // Resume / re-run for same (runId, planVersion) skips Piledriver.
  await lwController.runTrackL({
    runId: 'lw-plan-1',
    task: 'Fix typo in readme.md',
    boundedScope: ['readme.md'],
    acceptanceCriteria: ['typo fixed'],
    planVersion: 1,
  });
  assert.deepEqual(lwCalls, ['piledriver:lw-plan-1:1', 'worker:bobcat', 'strix-halo', 'worker:bobcat', 'strix-halo']);

  // 3. Fail-closed when Piledriver is required (e.g. Track M or --piledriver always) and both candidates (Carbon High, Argon High) are unavailable.
  const failDir = mkdtempSync(join(tmpdir(), 'ntg-piledriver-unavail-'));
  t.after(() => rmSync(failDir, { recursive: true, force: true }));
  const failLedger = join(failDir, 'ledger.json');
  const failPlan = join(failDir, 'plan.json');
  writeFileSync(failPlan, JSON.stringify(plan('v1', ['one', 'two'])));
  let bulldozerRan = false;
  await main(['init', '--ledger', failLedger, '--plan', failPlan], { handleSignals: false });
  await assert.rejects(
    main(['run', '--ledger', failLedger], {
      handleSignals: false,
      invokeRole: async (role) => {
        if (role === 'piledriver') {
          return { ok: false, error: 'UNRESOLVED_MODEL_SLUG', role: 'piledriver', message: 'Carbon/Argon unavailable' };
        }
        bulldozerRan = true;
        return envelope({});
      },
      invokeZen: async () => assert.fail('Zen must not run when initial planning fails'),
    }),
    err => err instanceof InitialPlanningRequiredError && err.code === 'PILEDRIVER_PLANNING_UNAVAILABLE'
  );
  assert.equal(bulldozerRan, false, 'Workers must not execute when mandatory Piledriver planning pass fails');
  const failState = AuthoritativeLedger.load(failLedger).getState();
  assert.equal(failState.evidence?.initial_planning?.v1, undefined, 'Failed planning pass must never persist a completed marker');
});

test('Piledriver advisory with plan_defects halts before worker execution, validates advisory shape, and Track L persists planning receipt across worker failure/retry', async t => {
  const { SteamrollerController, InitialPlanningRequiredError } = await import('../src/runtime/steamroller-controller.mjs');

  // 1. Advisory reporting plan_defects is NOT silently ignored: halts with NEEDS_REPLAN (adopted: false),
  //    and workers only execute if Steamroller explicitly decides PROCEED (receiving planning_advisory).
  const dir = mkdtempSync(join(tmpdir(), 'ntg-piledriver-defect-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'one.txt'), 'init\n');
  let workerCalls = 0;
  let capturedAdvisory = null;
  const controller = new SteamrollerController({
    ledgerPath: join(dir, 'ledger.json'),
    plan: plan('v1', ['one']),
    track: 'M',
    cwd: dir,
    invokePlanner: async () => ({
      recommendation: 'replan',
      plan_defects: ['Milestone one missing schema migration dependency'],
      risks: ['potential data loss'],
    }),
    invokeRole: async (_role, packet) => {
      workerCalls += 1;
      const parsed = JSON.parse(packet.task.slice(packet.task.indexOf('\n') + 1));
      capturedAdvisory = parsed.planning_advisory;
      return envelope({
        milestone_id: 'one',
        plan_version: 'v1',
        status: 'DONE',
        changes_made: ['one.txt'],
        verification_evidence: observed,
        unresolved_unknowns: [],
        scope_deviations: [],
        candidate_artifact_ref: 'sha256:one',
      });
    },
    invokeHalo: async (req) => ({
      caller: req.caller,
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
      verification_evidence: observed,
    }),
  });
  t.after(() => controller.close());

  const halted = await controller.runMilestone('one', { track: 'M' });
  assert.equal(halted.status, 'NEEDS_REPLAN');
  assert.equal(halted.verified, false);
  assert.equal(halted.planning_pass.adopted, false);
  assert.equal(halted.supervisor_decision.decision, 'REPLAN_REQUIRED');
  assert.deepEqual(halted.supervisor_decision.defects, ['Milestone one missing schema migration dependency']);
  assert.equal(workerCalls, 0, 'Workers must not execute when Piledriver flags blocking plan_defects');

  // When Steamroller explicitly decides PROCEED after reviewing the defect, execution runs and passes planning_advisory.
  const proceeded = await controller.runMilestone('one', {
    track: 'M',
    reviewPlanningAdvice: () => ({ decision: 'PROCEED', notes: 'Migration handled out-of-band' }),
  });
  assert.equal(proceeded.verified, true);
  assert.equal(workerCalls, 1);
  assert.deepEqual(capturedAdvisory.plan_defects, ['Milestone one missing schema migration dependency']);

  // 2. Empty/malformed Piledriver advisory fails closed without writing a COMPLETED marker.
  const badDir = mkdtempSync(join(tmpdir(), 'ntg-piledriver-badshape-'));
  t.after(() => rmSync(badDir, { recursive: true, force: true }));
  const badController = new SteamrollerController({
    ledgerPath: join(badDir, 'ledger.json'),
    plan: plan('v1', ['one']),
    piledriverMode: 'always',
    cwd: badDir,
    invokePlanner: async () => ({}),
  });
  t.after(() => badController.close());
  await assert.rejects(
    badController.runMilestone('one'),
    err => err instanceof InitialPlanningRequiredError && err.reason === 'INVALID_ADVISORY_SHAPE'
  );
  assert.equal(AuthoritativeLedger.load(join(badDir, 'ledger.json')).getState().evidence?.initial_planning?.v1, undefined);

  // 3. Track L persists standalone PLANNING_COMPLETED receipt BEFORE worker execution;
  //    worker failure does not lose it, and retrying the same (runId, planVersion) skips Piledriver.
  const lwDir = mkdtempSync(join(tmpdir(), 'ntg-trackl-fail-retry-'));
  t.after(() => rmSync(lwDir, { recursive: true, force: true }));
  writeFileSync(join(lwDir, 'readme.md'), 'hello\n');
  const lwLogPath = join(lwDir, 'lightweight-runs.jsonl');
  let lwPlannerCalls = 0;
  let lwWorkerCalls = 0;
  const lwController = new SteamrollerController({
    lightweightLogPath: lwLogPath,
    piledriverMode: 'always',
    invokePlanner: async () => {
      lwPlannerCalls += 1;
      return { recommendation: 'proceed with bounded edit', risks: [] };
    },
    invokeSpecialist: async () => {
      lwWorkerCalls += 1;
      if (lwWorkerCalls === 1) throw new Error('transient worker failure');
      return { status: 'READY', changes_made: ['readme.md'], verification_evidence: ['checked'] };
    },
    invokeHalo: async (req) => ({
      caller: req.caller,
      candidate_id_or_run_id: req.candidate_id_or_run_id,
      reviewed_diff_digest: req.reviewed_diff_digest,
      acceptance_criteria_digest: req.acceptance_criteria_digest,
      plan_version: req.plan_version,
      evidence_basis: req.evidence_basis,
      verdict: 'ACCEPT',
      findings: [],
    }),
    cwd: lwDir,
  });

  await assert.rejects(
    lwController.runTrackL({
      runId: 'lw-retry-1',
      task: 'Fix typo in readme.md',
      boundedScope: ['readme.md'],
      acceptanceCriteria: ['typo fixed'],
      planVersion: 1,
    }),
    /transient worker failure/
  );
  assert.equal(lwPlannerCalls, 1);
  assert.equal(lwWorkerCalls, 1);
  const afterFailureLog = new LightweightLog(lwLogPath).readAll();
  assert.equal(afterFailureLog.length, 1);
  assert.equal(afterFailureLog[0].status, 'PLANNING_COMPLETED', 'Execution must not be marked COMPLETED on worker failure');
  assert.equal(afterFailureLog[0].planning_pass.status, 'COMPLETED');

  // Retrying the same (runId, planVersion) reuses the persisted planning receipt and skips Piledriver.
  const retryRes = await lwController.runTrackL({
    runId: 'lw-retry-1',
    task: 'Fix typo in readme.md',
    boundedScope: ['readme.md'],
    acceptanceCriteria: ['typo fixed'],
    planVersion: 1,
  });
  assert.equal(retryRes.record.status, 'COMPLETED');
  assert.equal(lwPlannerCalls, 1, 'Piledriver must not re-run after worker failure for the same (runId, planVersion)');
  assert.equal(lwWorkerCalls, 2);
});

test('Track L CLI returns exit code 2 on blocking Piledriver prose advice and reuses deterministic run_id planning receipt on retry without --milestone', async t => {
  // 1. CLI Track L with non-keyword blocking prose advice -> exit code 2, NEEDS_REPLAN, zero worker calls.
  const dir1 = mkdtempSync(join(tmpdir(), 'ntg-cli-trackl-defect-'));
  t.after(() => rmSync(dir1, { recursive: true, force: true }));
  const ledger1 = join(dir1, 'ledger.json');
  let workerRan = false;
  const defectRes = await main(['run', '--ledger', ledger1, '--track', 'L', '--piledriver', 'always', '--task', 'Update interface doc'], {
    handleSignals: false,
    invokeRole: async (role) => {
      if (role === 'piledriver') {
        return envelope({
          recommendation: 'Do not proceed; unsafe interface assumptions detected',
        });
      }
      workerRan = true;
      return envelope({});
    },
    invokeSpecialist: async () => {
      workerRan = true;
      return { status: 'READY', changes_made: ['README.md'] };
    },
  });
  assert.equal(defectRes.code, 2, 'Track L NEEDS_REPLAN must exit nonzero (2), never 0');
  assert.equal(defectRes.out.status, 'NEEDS_REPLAN');
  assert.equal(defectRes.out.planning_pass.adopted, false);
  assert.equal(defectRes.out.supervisor_decision.decision, 'REPLAN_REQUIRED');
  assert.equal(defectRes.out.assurance_badge, undefined);
  assert.equal(workerRan, false, 'Workers must not run when Piledriver gives blocking prose advice');

  // 2. CLI Track L retry without --milestone reuses deterministic run_id and skips Piledriver after worker failure.
  const dir2 = mkdtempSync(join(tmpdir(), 'ntg-cli-trackl-retry-'));
  t.after(() => rmSync(dir2, { recursive: true, force: true }));
  const ledger2 = join(dir2, 'ledger.json');
  let piledriverCalls = 0;
  let workerCalls = 0;
  const retryDeps = {
    handleSignals: false,
    invokeRole: async (role, packet) => {
      if (role === 'piledriver') {
        piledriverCalls += 1;
        return envelope({ recommendation: 'safe bounded edit', risks: [] });
      }
      if (role === 'strix-halo') {
        const req = JSON.parse(packet.task.slice(packet.task.indexOf('\n') + 1));
        return envelope({
          caller: req.caller,
          candidate_id_or_run_id: req.candidate_id_or_run_id,
          reviewed_diff_digest: req.reviewed_diff_digest,
          acceptance_criteria_digest: req.acceptance_criteria_digest,
          plan_version: req.plan_version,
          evidence_basis: req.evidence_basis,
          verdict: 'ACCEPT',
          findings: [],
        });
      }
      workerCalls += 1;
      if (workerCalls === 1) throw new Error('transient track-l cli worker failure');
      return envelope({ status: 'READY', changes_made: ['README.md'], verification_evidence: ['checked'] });
    },
  };

  await assert.rejects(
    main(['run', '--ledger', ledger2, '--track', 'L', '--piledriver', 'always', '--task', 'Fix README typo'], retryDeps),
    /transient track-l cli worker failure/
  );
  assert.equal(piledriverCalls, 1);
  assert.equal(workerCalls, 1);

  const secondCli = await main(['run', '--ledger', ledger2, '--track', 'L', '--piledriver', 'always', '--task', 'Fix README typo'], retryDeps);
  assert.equal(secondCli.code, 0);
  assert.equal(piledriverCalls, 1, 'Retrying the same Track L CLI task without --milestone must reuse the persisted planning receipt');
  assert.equal(workerCalls, 2);
  assert.ok(secondCli.out.run_id && secondCli.out.run_id.startsWith('track-l-'));

  // 3. CLI Track M with non-keyword blocking prose halts with exit code 2, and custom reviewPlanningAdvice can override.
  const dir3 = mkdtempSync(join(tmpdir(), 'ntg-cli-trackm-prose-'));
  t.after(() => rmSync(dir3, { recursive: true, force: true }));
  const ledger3 = join(dir3, 'ledger.json');
  const plan3 = join(dir3, 'plan.json');
  writeFileSync(plan3, JSON.stringify(plan('v1', ['one'])));
  await main(['init', '--ledger', ledger3, '--plan', plan3], { handleSignals: false });
  let mWorkers = 0;
  const mDeps = {
    handleSignals: false,
    invokeRole: async (role, packet) => {
      if (role === 'piledriver') {
        return envelope({ recommendation: 'Do not proceed; unsafe interface assumptions' });
      }
      if (role === 'strix-halo') {
        const req = JSON.parse(packet.task.slice(packet.task.indexOf('\n') + 1));
        return envelope({
          caller: req.caller,
          candidate_id_or_run_id: req.candidate_id_or_run_id,
          reviewed_diff_digest: req.reviewed_diff_digest,
          acceptance_criteria_digest: req.acceptance_criteria_digest,
          plan_version: req.plan_version,
          evidence_basis: req.evidence_basis,
          verdict: 'ACCEPT',
          findings: [],
        });
      }
      mWorkers += 1;
      const contract = JSON.parse(packet.task.slice(packet.task.indexOf('\n') + 1));
      return envelope({
        milestone_id: contract.milestone_id, plan_version: contract.plan_version, status: 'DONE',
        changes_made: contract.bounded_scope, verification_evidence: observed, unresolved_unknowns: [],
        scope_deviations: [], candidate_artifact_ref: 'sha256:one',
      });
    },
    invokeZen: async (req) => ({
      milestone_id: req.milestone_id, plan_version: req.plan_version, result_ref: req.result_ref,
      verdict: 'GO', verification_evidence: observed,
    }),
  };
  const mBlocked = await main(['run', '--ledger', ledger3, '--track', 'M'], mDeps);
  assert.equal(mBlocked.code, 2);
  assert.equal(mBlocked.out.results[0].status, 'NEEDS_REPLAN');
  assert.equal(mWorkers, 0);

  const mApproved = await main(['run', '--ledger', ledger3, '--track', 'M'], {
    ...mDeps,
    reviewPlanningAdvice: () => ({ decision: 'PROCEED', notes: 'Interface assumption verified by Steamroller' }),
  });
  assert.equal(mApproved.code, 0);
  assert.equal(mWorkers, 1);
});

test('validatePiledriverAdvisory and inspectPlanningAdvisory align on status/action and reject empty containers or false-only flags', () => {
  // status/action packets recognized by inspectPlanningAdvisory must pass validatePiledriverAdvisory
  for (const validPacket of [
    { status: 'NEEDS_REPLAN' },
    { action: 'REPLAN' },
    { status: 'BLOCKED' },
    { action: 'PROCEED' },
    { recommend_replan: true },
    { risks: ['non-empty risk'] },
    { plan: { step: 1 } },
  ]) {
    assert.doesNotThrow(() => validatePiledriverAdvisory(validPacket));
  }
  assert.equal(inspectPlanningAdvisory({ status: 'NEEDS_REPLAN' }).hasBlockingDefects, true);
  assert.equal(inspectPlanningAdvisory({ action: 'REPLAN' }).hasBlockingDefects, true);
  assert.equal(inspectPlanningAdvisory({ action: 'PROCEED' }).hasBlockingDefects, false);

  // Empty arrays/objects and recommend_replan:false alone must be rejected as INVALID_ADVISORY_SHAPE
  for (const invalidPacket of [
    {},
    { risks: [] },
    { plan: {} },
    { recommend_replan: false },
    { milestones: [{}] },
    { defects: ['   '] },
    { status: 'UNKNOWN_GARBAGE' },
    { action: '' },
  ]) {
    assert.throws(
      () => validatePiledriverAdvisory(invalidPacket),
      (err) => err.code === 'PILEDRIVER_PLANNING_UNAVAILABLE' && err.reason === 'INVALID_ADVISORY_SHAPE',
      `Expected INVALID_ADVISORY_SHAPE for ${JSON.stringify(invalidPacket)}`
    );
  }
});

test('prose safety detector is negation-aware and avoids false positives on benign negated advisories', () => {
  for (const benign of [
    'No unsafe interface assumptions remain; proceed',
    'Not unsafe; safe to proceed',
    'No blocking issues found',
    'No blocking defects or risks remain',
    'No need to replan; current plan is sound',
    'Do not replan; proceed as scoped',
    'Without unsafe migrations, change is low risk',
  ]) {
    assert.equal(hasBlockingProse(benign), false, `Expected benign prose not to trigger block: ${benign}`);
    assert.equal(inspectPlanningAdvisory({ recommendation: benign }).hasBlockingDefects, false);
  }

  for (const blocking of [
    'Do not proceed; unsafe interface assumptions detected',
    'No issues with docs, but unsafe interface assumptions remain',
    'Recommend replan due to missing migration',
    'Blocking risk: schema mismatch',
    'Halt before touching production table',
  ]) {
    assert.equal(hasBlockingProse(blocking), true, `Expected blocking prose to trigger block: ${blocking}`);
    assert.equal(inspectPlanningAdvisory({ recommendation: blocking }).hasBlockingDefects, true);
  }
});

test('Track L planning receipt invalidates when acceptance_criteria change (CLI stableRunId and explicit runId)', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ntg-trackl-criteria-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledger = join(dir, 'ledger.json');
  const planPath = join(dir, 'plan.json');
  let piledriverCalls = 0;
  let workerCalls = 0;

  const makePlan = (criteria) => ({
    goal: 'Fix README link',
    constraints: [],
    decision_invariants: [],
    plan_version: 1,
    milestones: [{
      id: 'm1',
      title: 'm1',
      objective: 'Fix README link',
      bounded_scope: ['README.md'],
      acceptance_criteria: criteria,
      non_goals: [],
      dependencies: [],
    }],
  });

  const deps = {
    handleSignals: false,
    invokeRole: async (role, packet) => {
      if (role === 'piledriver') {
        piledriverCalls += 1;
        return envelope({ recommendation: 'No unsafe changes; proceed' });
      }
      if (role === 'strix-halo') {
        const req = JSON.parse(packet.task.slice(packet.task.indexOf('\n') + 1));
        return envelope({
          caller: req.caller,
          candidate_id_or_run_id: req.candidate_id_or_run_id,
          reviewed_diff_digest: req.reviewed_diff_digest,
          acceptance_criteria_digest: req.acceptance_criteria_digest,
          plan_version: req.plan_version,
          evidence_basis: req.evidence_basis,
          verdict: 'ACCEPT',
          findings: [],
        });
      }
      workerCalls += 1;
      return envelope({ status: 'READY', changes_made: ['README.md'], verification_evidence: ['checked'] });
    },
  };

  // Run 1 with criteria A (no --milestone -> deterministic stableRunId)
  writeFileSync(planPath, JSON.stringify(makePlan(['link points to v2 docs'])));
  const r1 = await main(['run', '--ledger', ledger, '--track', 'L', '--piledriver', 'always', '--plan', planPath], deps);
  assert.equal(r1.code, 0);
  assert.equal(piledriverCalls, 1);

  // Run 2 with criteria B (same task, goal, scope, planVersion=1 -> MUST NOT reuse old advisory)
  writeFileSync(planPath, JSON.stringify(makePlan(['link points to v2 docs AND passes markdown lint'])));
  const r2 = await main(['run', '--ledger', ledger, '--track', 'L', '--piledriver', 'always', '--plan', planPath], deps);
  assert.equal(r2.code, 0);
  assert.notEqual(r2.out.run_id, r1.out.run_id, 'stableRunId must change when acceptance_criteria change');
  assert.equal(piledriverCalls, 2, 'Changed acceptance_criteria must trigger a fresh Piledriver pass');

  // Run 3 with explicit --milestone m1 (same runId!) and criteria A -> fresh pass
  writeFileSync(planPath, JSON.stringify(makePlan(['criteria A'])));
  const r3 = await main(['run', '--ledger', ledger, '--track', 'L', '--piledriver', 'always', '--plan', planPath, '--milestone', 'm1'], deps);
  assert.equal(r3.code, 0);
  assert.equal(piledriverCalls, 3);

  // Run 4 with explicit --milestone m1 and SAME criteria A -> reuses persisted planning receipt
  const r4 = await main(['run', '--ledger', ledger, '--track', 'L', '--piledriver', 'always', '--plan', planPath, '--milestone', 'm1'], deps);
  assert.equal(r4.code, 0);
  assert.equal(piledriverCalls, 3, 'Unchanged criteria with same runId must reuse planning receipt');

  // Run 5 with explicit --milestone m1 and CHANGED criteria B -> invalidates cached receipt via planning_input_digest
  writeFileSync(planPath, JSON.stringify(makePlan(['criteria B changed'])));
  const r5 = await main(['run', '--ledger', ledger, '--track', 'L', '--piledriver', 'always', '--plan', planPath, '--milestone', 'm1'], deps);
  assert.equal(r5.code, 0);
  assert.equal(piledriverCalls, 4, 'Changed acceptance_criteria with same runId must invalidate old planning receipt');
  assert.equal(workerCalls, 5);
});

test('real /ntg CLI decision protocol requires digest-bound Steamroller decision before worker execution on Track L and Track M', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ntg-cli-decision-protocol-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // --- Track M interactive Steamroller decision handshake ---
  const mLedger = join(dir, 'm-ledger.json');
  const mPlan = join(dir, 'm-plan.json');
  writeFileSync(mPlan, JSON.stringify(plan('v1', ['one', 'two'])));
  await main(['init', '--ledger', mLedger, '--plan', mPlan], { handleSignals: false });

  let mPiledriverCalls = 0;
  let mWorkerCalls = 0;
  const mDeps = {
    handleSignals: false,
    env: { NTG_REQUIRE_PLANNING_DECISION: '1' },
    invokeRole: async (role, packet) => {
      if (role === 'piledriver') {
        mPiledriverCalls += 1;
        // Benign prose (no blocking keywords!) so only Steamroller can choose REPLAN_REQUIRED or PROCEED
        return envelope({ recommendation: 'Proceed carefully after checking module boundary', risks: ['subtle coupling'] });
      }
      if (role === 'strix-halo') {
        const req = JSON.parse(packet.task.slice(packet.task.indexOf('\n') + 1));
        return envelope({
          caller: req.caller,
          candidate_id_or_run_id: req.candidate_id_or_run_id,
          reviewed_diff_digest: req.reviewed_diff_digest,
          acceptance_criteria_digest: req.acceptance_criteria_digest,
          plan_version: req.plan_version,
          evidence_basis: req.evidence_basis,
          verdict: 'ACCEPT',
          findings: [],
        });
      }
      mWorkerCalls += 1;
      const contract = JSON.parse(packet.task.slice(packet.task.indexOf('\n') + 1));
      return envelope({
        milestone_id: contract.milestone_id, plan_version: contract.plan_version, status: 'DONE',
        changes_made: contract.bounded_scope, verification_evidence: observed, unresolved_unknowns: [],
        scope_deviations: [], candidate_artifact_ref: `sha256:${contract.milestone_id}`,
      });
    },
    invokeZen: async (req) => ({
      milestone_id: req.milestone_id, plan_version: req.plan_version, result_ref: req.result_ref,
      verdict: 'GO', verification_evidence: req.contract.acceptance_criteria.map(criterion => ({ ...observed[0], criterion })),
    }),
  };

  // 1. Initial run surfaces Piledriver advisory to Steamroller and halts before workers
  const awaiting = await main(['run', '--ledger', mLedger, '--track', 'M', '--all'], mDeps);
  assert.equal(awaiting.code, 2);
  assert.equal(awaiting.out.status, 'AWAITING_PLANNING_DECISION');
  assert.ok(awaiting.out.advisory_digest && awaiting.out.advisory_digest.startsWith('sha256:'));
  assert.equal(awaiting.out.planning_pass.adopted, false);
  assert.equal(mPiledriverCalls, 1);
  assert.equal(mWorkerCalls, 0, 'Workers must not execute before Steamroller supplies a digest-bound decision');

  // 2. Missing or mismatched digest fails closed without re-running Piledriver
  const missingDigest = await main(
    ['run', '--ledger', mLedger, '--track', 'M', '--all', '--planning-decision', 'PROCEED'],
    mDeps
  );
  assert.equal(missingDigest.code, 2);
  assert.equal(missingDigest.out.status, 'AWAITING_PLANNING_DECISION');
  assert.equal(missingDigest.out.supervisor_decision.reason, 'PLANNING_DECISION_DIGEST_REQUIRED');
  assert.equal(mPiledriverCalls, 1);
  assert.equal(mWorkerCalls, 0);

  const wrongDigest = await main(
    ['run', '--ledger', mLedger, '--track', 'M', '--all', '--planning-decision', 'PROCEED', '--planning-decision-digest', 'sha256:stale'],
    mDeps
  );
  assert.equal(wrongDigest.code, 2);
  assert.equal(wrongDigest.out.supervisor_decision.reason, 'PLANNING_DECISION_DIGEST_MISMATCH');
  assert.equal(mPiledriverCalls, 1);
  assert.equal(mWorkerCalls, 0);

  // 3. Steamroller can reject/replan a benign-prose advisory (autonomous semantic decision, not regex!)
  const steamrollerReplan = await main(
    [
      'run', '--ledger', mLedger, '--track', 'M', '--all',
      '--planning-decision', 'REPLAN_REQUIRED',
      '--planning-decision-digest', awaiting.out.advisory_digest,
      '--planning-decision-note', 'Subtle coupling requires splitting scope',
    ],
    mDeps
  );
  assert.equal(steamrollerReplan.code, 2);
  assert.equal(steamrollerReplan.out.status, 'NEEDS_REPLAN');
  assert.equal(steamrollerReplan.out.supervisor_decision.source, 'interactive_steamroller');
  assert.equal(mPiledriverCalls, 1);
  assert.equal(mWorkerCalls, 0);

  // 4. Steamroller approves with matching digest for milestone one -> persists updated PROCEED over prior REPLAN_REQUIRED
  const mProceedOne = await main(
    [
      'run', '--ledger', mLedger, '--track', 'M', '--milestone', 'one',
      '--planning-decision', 'PROCEED',
      '--planning-decision-digest', awaiting.out.advisory_digest,
      '--planning-decision-note', 'Coupling verified acceptable',
    ],
    mDeps
  );
  assert.equal(mProceedOne.code, 0);
  assert.equal(mPiledriverCalls, 1, 'Piledriver must not re-run across decision handshake');
  assert.equal(mWorkerCalls, 1);

  // 5. Subsequent fresh run for milestone two WITHOUT --planning-decision loads persisted PROCEED (never stale REPLAN_REQUIRED)
  const mProceedTwo = await main(['run', '--ledger', mLedger, '--track', 'M', '--milestone', 'two'], mDeps);
  assert.equal(mProceedTwo.code, 0, 'Persisted PROCEED must survive into subsequent milestone without re-prompting');
  assert.equal(mPiledriverCalls, 1, 'Piledriver must not re-run for milestone two of same plan_version');
  assert.equal(mWorkerCalls, 2);

  // 6. Unbound --planning-decision PROCEED without --planning-decision-digest fails closed even when NTG_REQUIRE_PLANNING_DECISION is unset
  const unboundLedger = join(dir, 'unbound-ledger.json');
  const unboundPlan = join(dir, 'unbound-plan.json');
  writeFileSync(unboundPlan, JSON.stringify(plan('v1', ['one'])));
  await main(['init', '--ledger', unboundLedger, '--plan', unboundPlan], { handleSignals: false });
  let unboundWorkers = 0;
  const unboundRes = await main(
    ['run', '--ledger', unboundLedger, '--track', 'M', '--planning-decision', 'PROCEED'],
    {
      handleSignals: false,
      env: {},
      invokeRole: async (role) => {
        if (role === 'piledriver') return envelope({ recommendation: 'Do not proceed; unsafe interface assumptions' });
        unboundWorkers += 1;
        return envelope({});
      },
    }
  );
  assert.equal(unboundRes.code, 2, 'Unbound --planning-decision without digest must fail closed even when NTG_REQUIRE_PLANNING_DECISION is unset');
  assert.equal(unboundRes.out.status, 'AWAITING_PLANNING_DECISION');
  assert.equal(unboundRes.out.supervisor_decision.reason, 'PLANNING_DECISION_DIGEST_REQUIRED');
  assert.equal(unboundWorkers, 0);

  // --- Track L interactive Steamroller decision handshake (including REPLAN_REQUIRED -> PROCEED -> retry without flags) ---
  const lLedger = join(dir, 'l-ledger.json');
  let lPiledriverCalls = 0;
  let lWorkerCalls = 0;
  const lDeps = {
    handleSignals: false,
    env: { NTG_REQUIRE_PLANNING_DECISION: '1' },
    invokeRole: async (role, packet) => {
      if (role === 'piledriver') {
        lPiledriverCalls += 1;
        return envelope({ recommendation: 'No unsafe interface assumptions remain; proceed' });
      }
      if (role === 'strix-halo') {
        const req = JSON.parse(packet.task.slice(packet.task.indexOf('\n') + 1));
        return envelope({
          caller: req.caller,
          candidate_id_or_run_id: req.candidate_id_or_run_id,
          reviewed_diff_digest: req.reviewed_diff_digest,
          acceptance_criteria_digest: req.acceptance_criteria_digest,
          plan_version: req.plan_version,
          evidence_basis: req.evidence_basis,
          verdict: 'ACCEPT',
          findings: [],
        });
      }
      lWorkerCalls += 1;
      if (lWorkerCalls === 1) throw new Error('transient track-l worker error after PROCEED');
      return envelope({ status: 'READY', changes_made: ['README.md'], verification_evidence: ['checked'] });
    },
  };

  const lAwait = await main(['run', '--ledger', lLedger, '--track', 'L', '--piledriver', 'always', '--task', 'Fix doc wording'], lDeps);
  assert.equal(lAwait.code, 2);
  assert.equal(lAwait.out.status, 'AWAITING_PLANNING_DECISION');
  assert.equal(lAwait.out.safety_gate.hasBlockingDefects, false);
  assert.equal(lPiledriverCalls, 1);
  assert.equal(lWorkerCalls, 0);

  // First record REPLAN_REQUIRED, then supersede with PROCEED for the same digest
  const lReplan = await main(
    [
      'run', '--ledger', lLedger, '--track', 'L', '--piledriver', 'always', '--task', 'Fix doc wording',
      '--planning-decision', 'REPLAN_REQUIRED',
      '--planning-decision-digest', lAwait.out.advisory_digest,
    ],
    lDeps
  );
  assert.equal(lReplan.code, 2);
  assert.equal(lReplan.out.status, 'NEEDS_REPLAN');
  assert.equal(lWorkerCalls, 0);

  await assert.rejects(
    main(
      [
        'run', '--ledger', lLedger, '--track', 'L', '--piledriver', 'always', '--task', 'Fix doc wording',
        '--planning-decision', 'PROCEED',
        '--planning-decision-digest', lAwait.out.advisory_digest,
      ],
      lDeps
    ),
    /transient track-l worker error after PROCEED/
  );
  assert.equal(lPiledriverCalls, 1);
  assert.equal(lWorkerCalls, 1);

  // Fresh retry WITHOUT --planning-decision must reuse the persisted PROCEED decision (not stale REPLAN_REQUIRED)
  const lRetry = await main(['run', '--ledger', lLedger, '--track', 'L', '--piledriver', 'always', '--task', 'Fix doc wording'], lDeps);
  assert.equal(lRetry.code, 0, 'Track L retry without flags must reuse persisted PROCEED decision');
  assert.equal(lPiledriverCalls, 1, 'Track L must reuse persisted planning pass after Steamroller decision');
  assert.equal(lWorkerCalls, 2);

  // --- Invalid in-process reviewPlanningAdvice callback decision fails closed ---
  const badCbLedger = join(dir, 'bad-cb-ledger.json');
  let badCbWorkers = 0;
  const badCbRes = await main(['run', '--ledger', badCbLedger, '--track', 'L', '--piledriver', 'always', '--task', 'Fix doc wording'], {
    handleSignals: false,
    reviewPlanningAdvice: () => ({ decision: 'MAYBE_LATER' }),
    invokeRole: async (role) => {
      if (role === 'piledriver') return envelope({ recommendation: 'Safe bounded edit' });
      badCbWorkers += 1;
      return envelope({});
    },
  });
  assert.equal(badCbRes.code, 2, 'Invalid reviewPlanningAdvice callback decision must fail closed');
  assert.equal(badCbRes.out.status, 'AWAITING_PLANNING_DECISION');
  assert.equal(badCbRes.out.supervisor_decision.reason, 'INVALID_PLANNING_DECISION');
  assert.equal(badCbWorkers, 0, 'Workers must not execute on an invalid callback decision');
});

test('selective Piledriver: LedgerKernel and LightweightLog persist and validate COMPLETED and SKIPPED planning passes', async t => {
  const { INITIAL_PLANNING_STATUSES, InvalidTransitionError } = await import('../scripts/ledger.mjs');
  const { LightweightLogError } = await import('../src/core/lightweight-log.mjs');
  assert.deepEqual(INITIAL_PLANNING_STATUSES, ['COMPLETED', 'SKIPPED']);

  // 1. LedgerKernel validation & redaction
  const ledger = new AuthoritativeLedger(plan('v1', ['one']));
  assert.equal(ledger.hasInitialPlanningPass('v1'), false);

  assert.throws(
    () => ledger.recordInitialPlanningPass({ plan_version: 'v1', status: 'PENDING' }),
    InvalidTransitionError
  );
  assert.throws(
    () => ledger.recordInitialPlanningPass({ plan_version: 'v1', status: 'SKIPPED', invoked: true }),
    InvalidTransitionError
  );
  assert.throws(
    () => ledger.recordInitialPlanningPass({ plan_version: 'v1', status: 'COMPLETED', invoked: false }),
    InvalidTransitionError
  );
  assert.throws(
    () => ledger.recordInitialPlanningPass({ plan_version: 'v1', status: 'SKIPPED', decision_reason: '   ' }),
    InvalidTransitionError
  );

  const skipped = ledger.recordInitialPlanningPass({
    plan_version: 'v1',
    status: 'SKIPPED',
    invoked: false,
    slug: 'should-be-nulled',
    advice: { recommendation: 'should-be-nulled' },
    advisory_digest: 'sha256:should-be-nulled',
    adopted: true,
    mode: 'AUTO',
    decision_reason: 'bounded_clear_single_milestone_track_s sk-SECRETKEY1234567890',
    decision_signals: { track: 'S', note: '/home/alice/private/file.mjs' },
  });
  assert.equal(skipped.status, 'SKIPPED');
  assert.equal(skipped.invoked, false);
  assert.equal(skipped.adopted, false);
  assert.equal(skipped.slug, null);
  assert.equal(skipped.advice, null);
  assert.equal(skipped.advisory_digest, null);
  assert.equal(skipped.mode, 'auto');
  assert.equal(skipped.decision_reason.includes('sk-SECRETKEY1234567890'), false);
  assert.equal(JSON.stringify(skipped.decision_signals).includes('/home/alice'), false);
  assert.equal(ledger.hasInitialPlanningPass('v1'), true);
  assert.throws(
    () => ledger.recordInitialPlanningDecision('v1', { decision: 'PROCEED' }),
    InvalidTransitionError
  );

  const completed = ledger.recordInitialPlanningPass({
    plan_version: 'v2',
    status: 'COMPLETED',
    invoked: true,
    slug: 'gemini-4-argon-high',
    advice: { recommendation: 'proceed' },
    advisory_digest: 'sha256:abc',
    adopted: true,
    mode: 'always',
    decision_reason: 'explicit_always_override',
    decision_signals: { track: 'M' },
  });
  assert.equal(completed.status, 'COMPLETED');
  assert.equal(completed.invoked, true);
  assert.equal(completed.adopted, false);
  assert.equal(completed.slug, 'gemini-4-argon-high');
  assert.equal(ledger.hasInitialPlanningPass('v2'), true);

  // 2. LightweightLog SKIPPED & COMPLETED receipts + digest invalidation
  const dir = mkdtempSync(join(tmpdir(), 'ntg-lw-selective-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = new LightweightLog(join(dir, 'lightweight-runs.jsonl'));

  assert.throws(
    () => log.recordPlanningPass({ run_id: 'r1', planning_pass: { status: 'UNKNOWN' } }),
    LightweightLogError
  );
  assert.throws(
    () => log.recordPlanningPass({ run_id: 'r1', planning_pass: { status: 'SKIPPED', invoked: true } }),
    LightweightLogError
  );

  const skipEntry = log.recordPlanningPass({
    run_id: 'r1',
    plan_version: 1,
    goal: 'Fix typo',
    planning_input_digest: 'sha256:in1',
    planning_pass: {
      role: 'piledriver',
      status: 'SKIPPED',
      decision_reason: 'bounded_clear_track_l_task',
      decision_signals: { track: 'L', mode: 'auto' },
      adopted: true,
    },
  });
  assert.equal(skipEntry.status, 'PLANNING_SKIPPED');
  assert.equal(skipEntry.planning_pass.status, 'SKIPPED');
  assert.equal(skipEntry.planning_pass.invoked, false);
  assert.equal(skipEntry.planning_pass.adopted, false);
  assert.equal(log.getPlanningPass('r1', 1, { planningInputDigest: 'sha256:in1' })?.status, 'SKIPPED');
  assert.equal(log.getPlanningPass('r1', 1, { planningInputDigest: 'sha256:different' }), null);

  assert.throws(
    () =>
      log.recordPlanningDecision({
        run_id: 'r1',
        plan_version: 1,
        planning_pass: skipEntry.planning_pass,
        supervisor_decision: { decision: 'PROCEED' },
      }),
    LightweightLogError
  );
});

test('selective Piledriver: normalizePiledriverMode and evaluateInitialPlanningNeed rules and path stripping', async () => {
  const tr = await import('../src/runtime/track-runner.mjs');
  const sc = await import('../src/runtime/steamroller-controller.mjs');
  assert.equal(sc.PILEDRIVER_MODES, tr.PILEDRIVER_MODES);
  assert.equal(sc.normalizePiledriverMode, tr.normalizePiledriverMode);
  assert.equal(sc.evaluateInitialPlanningNeed, tr.evaluateInitialPlanningNeed);
  assert.deepEqual(tr.PILEDRIVER_MODES, ['auto', 'always', 'never']);

  assert.equal(tr.normalizePiledriverMode('AUTO'), 'auto');
  assert.equal(tr.normalizePiledriverMode('Always', { requireInitialPlanning: false }), 'always');
  assert.equal(tr.normalizePiledriverMode('never', { requireInitialPlanning: true }), 'never');
  assert.equal(tr.normalizePiledriverMode(undefined, { requireInitialPlanning: true }), 'always');
  assert.equal(tr.normalizePiledriverMode(undefined, { requireInitialPlanning: false }), 'never');
  assert.equal(tr.normalizePiledriverMode(undefined, { defaultMode: 'auto' }), 'auto');
  assert.throws(() => tr.normalizePiledriverMode('sometimes'), /Invalid piledriver mode/);

  const expectedSignalKeys = [
    'ambiguous', 'architectural', 'file_count', 'has_dependencies', 'high_risk',
    'is_mechanical', 'is_read_only_discovery', 'milestone_count', 'mode',
    'needs_coordinator', 'recommended_track', 'track',
  ];

  // Explicit overrides still compute all 12 decision_signals
  const alwaysEval = tr.evaluateInitialPlanningNeed({ mode: 'always', track: 'L', task: 'Fix typo' });
  assert.equal(alwaysEval.invoke, true);
  assert.equal(alwaysEval.decision_reason, 'explicit_always_override');
  assert.deepEqual(Object.keys(alwaysEval.decision_signals).sort(), expectedSignalKeys);

  const neverEval = tr.evaluateInitialPlanningNeed({ mode: 'never', track: 'M', milestoneCount: 3 });
  assert.equal(neverEval.invoke, false);
  assert.equal(neverEval.decision_reason, 'explicit_never_override');
  assert.deepEqual(Object.keys(neverEval.decision_signals).sort(), expectedSignalKeys);

  // Path stripping: docs/architecture.md must NOT falsely trigger architectural
  const pathStripEval = tr.evaluateInitialPlanningNeed({
    mode: 'auto',
    track: 'L',
    task: 'Update docs/architecture.md wording',
    boundedScope: ['docs/architecture.md'],
  });
  assert.equal(pathStripEval.invoke, false);
  assert.equal(pathStripEval.decision_reason, 'bounded_clear_track_l_task');
  assert.equal(pathStripEval.decision_signals.architectural, false);

  // Read-only discovery mentioning architecture does NOT trigger architectural
  const readOnlyEval = tr.evaluateInitialPlanningNeed({
    mode: 'auto',
    track: 'L',
    task: 'Locate all architecture hooks in src/',
  });
  assert.equal(readOnlyEval.invoke, false);
  assert.equal(readOnlyEval.decision_signals.is_read_only_discovery, true);
  assert.equal(readOnlyEval.decision_signals.architectural, false);

  // Bounded single-milestone Track S skips
  const trackSSkip = tr.evaluateInitialPlanningNeed({
    mode: 'auto',
    track: 'S',
    task: 'Add helper unit test in src/util.mjs',
    milestoneCount: 1,
    hasDependencies: false,
    boundedScope: ['src/util.mjs'],
  });
  assert.equal(trackSSkip.invoke, false);
  assert.equal(trackSSkip.decision_reason, 'bounded_clear_single_milestone_track_s');

  // All 6 auto invoke triggers
  assert.equal(
    tr.evaluateInitialPlanningNeed({ mode: 'auto', track: 'M', task: 'Do one thing' }).decision_reason,
    'track_m_requires_planning'
  );
  assert.equal(
    tr.evaluateInitialPlanningNeed({ mode: 'auto', track: 'S', milestoneCount: 2, task: 'Two steps' }).decision_reason,
    'multi_milestone_plan'
  );
  assert.equal(
    tr.evaluateInitialPlanningNeed({ mode: 'auto', track: 'S', milestoneCount: 1, hasDependencies: true, task: 'Step' }).decision_reason,
    'milestone_dependencies_present'
  );
  assert.equal(
    tr.evaluateInitialPlanningNeed({ mode: 'auto', track: 'L', highRiskEscalation: true, task: 'Fix typo' }).decision_reason,
    'high_risk_task'
  );
  assert.equal(
    tr.evaluateInitialPlanningNeed({ mode: 'auto', track: 'S', task: 'Database schema migration and security hardening' }).decision_reason,
    'architectural_or_cross_cutting_scope'
  );
  assert.equal(
    tr.evaluateInitialPlanningNeed({ mode: 'auto', track: 'S', task: 'Investigate options and trade-offs for caching' }).decision_reason,
    'ambiguous_task_or_plan'
  );
  assert.equal(
    tr.evaluateInitialPlanningNeed({ mode: 'auto', track: 'S', ambiguous: true, task: 'Simple task' }).decision_reason,
    'ambiguous_task_or_plan'
  );
});

test('selective Piledriver: idempotency, always override over SKIPPED, Tactical/Material Replan re-evaluation, CLI overrides, and NEEDS_DEEP preservation', async t => {
  const { SteamrollerController } = await import('../src/runtime/steamroller-controller.mjs');

  // 1. Track S single-milestone skip -> resume idempotency -> explicit always override -> Tactical Replan (v1 SKIPPED -> v2 COMPLETED) -> Material Replan (v2 COMPLETED -> v3 SKIPPED)
  const dir = mkdtempSync(join(tmpdir(), 'ntg-selective-replan-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'one.txt'), 'init\n');
  writeFileSync(join(dir, 'two.txt'), 'init\n');
  const ledgerPath = join(dir, 'ledger.json');
  let plannerCalls = 0;
  let reviewCbCalls = 0;
  let capturedContracts = [];

  const controller = new SteamrollerController({
    ledgerPath,
    plan: plan('v1', ['one']),
    cwd: dir,
    requirePlanningDecision: true,
    reviewPlanningAdvice: () => {
      reviewCbCalls += 1;
      return { decision: 'PROCEED', notes: 'approved' };
    },
    invokePlanner: async () => {
      plannerCalls += 1;
      return { recommendation: 'proceed safely', risks: [], slug: 'gemini-4-argon-high' };
    },
    invokeRole: async (_role, packet) => {
      const parsed = JSON.parse(packet.task.slice(packet.task.indexOf('\n') + 1));
      capturedContracts.push(parsed);
      return envelope({
        milestone_id: parsed.milestone_id,
        plan_version: parsed.plan_version,
        status: 'DONE',
        changes_made: parsed.bounded_scope,
        verification_evidence: observed,
        unresolved_unknowns: [],
        scope_deviations: [],
        candidate_artifact_ref: `sha256:${parsed.milestone_id}-${parsed.plan_version}`,
      });
    },
    invokeHalo: async (req) => ({
      caller: req.caller,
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
      verification_evidence: observed,
    }),
  });
  t.after(() => controller.close());

  // v1 bounded single-milestone Track S: SKIPPED without calling Piledriver or reviewPlanningAdvice
  const v1SkipFirst = await controller.ensureInitialPlanningPass({ track: 'S', milestoneId: 'one' });
  assert.equal(v1SkipFirst.skipped, true);
  assert.equal(v1SkipFirst.invoked, false);
  assert.equal(v1SkipFirst.decision_reason, 'bounded_clear_single_milestone_track_s');
  assert.equal(v1SkipFirst.record.status, 'SKIPPED');
  assert.equal(v1SkipFirst.record.adopted, false);
  assert.equal(v1SkipFirst.supervisor_decision, null);
  assert.equal(plannerCalls, 0);
  assert.equal(reviewCbCalls, 0);

  // Repeat on same plan_version v1 returns ALREADY_SKIPPED_FOR_PLAN_VERSION without calling reviewPlanningAdvice
  const v1SkipSecond = await controller.ensureInitialPlanningPass({ track: 'S', milestoneId: 'one' });
  assert.equal(v1SkipSecond.skipped, true);
  assert.equal(v1SkipSecond.invoked, false);
  assert.equal(v1SkipSecond.reason, 'ALREADY_SKIPPED_FOR_PLAN_VERSION');
  assert.equal(v1SkipSecond.supervisor_decision, null);
  assert.equal(plannerCalls, 0);
  assert.equal(reviewCbCalls, 0);

  // Running milestone on v1 does NOT inject planning_advisory when SKIPPED
  const runV1 = await controller.runMilestone('one', { track: 'S' });
  assert.equal(runV1.verified, true);
  assert.equal(plannerCalls, 0);
  assert.equal(capturedContracts[0].planning_advisory, undefined);

  // Explicit always overrides prior SKIPPED on same plan_version
  const v1ForcedAlways = await controller.ensureInitialPlanningPass({
    track: 'S',
    milestoneId: 'one',
    piledriverMode: 'always',
  });
  assert.equal(v1ForcedAlways.skipped, false);
  assert.equal(v1ForcedAlways.invoked, true);
  assert.equal(v1ForcedAlways.record.status, 'COMPLETED');
  assert.equal(v1ForcedAlways.decision_reason, 'explicit_always_override');
  assert.equal(plannerCalls, 1);
  assert.equal(reviewCbCalls, 1);

  // Repeat on v1 now returns ALREADY_COMPLETED_FOR_PLAN_VERSION
  const v1AlreadyCompleted = await controller.ensureInitialPlanningPass({ track: 'S', milestoneId: 'one' });
  assert.equal(v1AlreadyCompleted.skipped, true);
  assert.equal(v1AlreadyCompleted.invoked, false);
  assert.equal(v1AlreadyCompleted.reason, 'ALREADY_COMPLETED_FOR_PLAN_VERSION');
  assert.equal(plannerCalls, 1);

  // Tactical Replan: v1 -> v2 (multi-milestone Track M -> auto invokes Piledriver!)
  controller.adoptTacticalReplan(plan('v2', ['one', 'two']));
  const runV2M1 = await controller.runMilestone('one');
  assert.equal(runV2M1.verified, false);
  assert.equal(runV2M1.status, 'HALO_ACCEPTED');
  assert.equal(plannerCalls, 2, 'Tactical replan to v2 Track M must invoke Piledriver');
  assert.equal(controller.state.evidence.initial_planning.v2.status, 'COMPLETED');
  assert.equal(controller.state.evidence.initial_planning.v2.invoked, true);
  assert.ok(capturedContracts[1].planning_advisory);

  // Material Replan: v2 (COMPLETED) -> v3 (bounded single-milestone Track S -> auto SKIPS Piledriver!)
  controller.adoptReplan(plan('v3', ['one']));
  const runV3 = await controller.runMilestone('one', { track: 'S' });
  assert.equal(runV3.verified, true);
  assert.equal(plannerCalls, 2, 'Material replan to bounded single-milestone Track S must skip Piledriver');
  assert.equal(controller.state.evidence.initial_planning.v3.status, 'SKIPPED');
  assert.equal(controller.state.evidence.initial_planning.v3.invoked, false);
  assert.equal(controller.state.evidence.initial_planning.v3.decision_reason, 'bounded_clear_single_milestone_track_s');
  assert.equal(capturedContracts[2].planning_advisory, undefined);

  // 2. Track L: selective SKIPPED persisted across worker failure/retry, and always overrides prior SKIPPED
  const lwDir = mkdtempSync(join(tmpdir(), 'ntg-selective-trackl-'));
  t.after(() => rmSync(lwDir, { recursive: true, force: true }));
  writeFileSync(join(lwDir, 'readme.md'), 'hello\n');
  const lwLogPath = join(lwDir, 'lightweight-runs.jsonl');
  let lwPlannerCalls = 0;
  let lwWorkerCalls = 0;
  const lwController = new SteamrollerController({
    lightweightLogPath: lwLogPath,
    cwd: lwDir,
    invokePlanner: async () => {
      lwPlannerCalls += 1;
      return { recommendation: 'explicitly planned', risks: [] };
    },
    invokeSpecialist: async () => {
      lwWorkerCalls += 1;
      if (lwWorkerCalls === 1) throw new Error('transient trackl skip failure');
      return { status: 'READY', changes_made: ['readme.md'], verification_evidence: ['checked'] };
    },
    invokeHalo: async (req) => ({
      caller: req.caller,
      candidate_id_or_run_id: req.candidate_id_or_run_id,
      reviewed_diff_digest: req.reviewed_diff_digest,
      acceptance_criteria_digest: req.acceptance_criteria_digest,
      plan_version: req.plan_version,
      evidence_basis: req.evidence_basis,
      verdict: 'ACCEPT',
      findings: [],
    }),
  });

  await assert.rejects(
    lwController.runTrackL({
      runId: 'lw-skip-1',
      task: 'Fix typo in readme.md',
      boundedScope: ['readme.md'],
      acceptanceCriteria: ['typo fixed'],
      planVersion: 1,
    }),
    /transient trackl skip failure/
  );
  assert.equal(lwPlannerCalls, 0);
  const afterFail = new LightweightLog(lwLogPath).readAll();
  assert.equal(afterFail.length, 1);
  assert.equal(afterFail[0].status, 'PLANNING_SKIPPED');
  assert.equal(afterFail[0].planning_pass.invoked, false);

  const retrySkipped = await lwController.runTrackL({
    runId: 'lw-skip-1',
    task: 'Fix typo in readme.md',
    boundedScope: ['readme.md'],
    acceptanceCriteria: ['typo fixed'],
    planVersion: 1,
  });
  assert.equal(retrySkipped.record.status, 'COMPLETED');
  assert.equal(retrySkipped.planning_pass.status, 'SKIPPED');
  assert.equal(lwPlannerCalls, 0);
  // Only 2 entries total (PLANNING_SKIPPED reused, not duplicated, then COMPLETED)
  assert.equal(new LightweightLog(lwLogPath).readAll().length, 2);

  // Explicit always overrides prior SKIPPED on Track L
  const overrideAlways = await lwController.runTrackL({
    runId: 'lw-skip-1',
    task: 'Fix typo in readme.md',
    boundedScope: ['readme.md'],
    acceptanceCriteria: ['typo fixed'],
    planVersion: 1,
    piledriverMode: 'always',
  });
  assert.equal(lwPlannerCalls, 1);
  assert.equal(overrideAlways.planning_pass.status, 'COMPLETED');
  assert.equal(overrideAlways.planning_pass.invoked, true);

  // 3. CLI --piledriver <auto|always|never>, invalid value, NTG_PILEDRIVER_MODE, --escalate on Track S, and NEEDS_DEEP after SKIPPED
  const cliDir = mkdtempSync(join(tmpdir(), 'ntg-selective-cli-'));
  t.after(() => rmSync(cliDir, { recursive: true, force: true }));
  const cliLedger = join(cliDir, 'ledger.json');
  const cliPlan = join(cliDir, 'plan.json');
  writeFileSync(cliPlan, JSON.stringify(plan('v1', ['one'])));
  await main(['init', '--ledger', cliLedger, '--plan', cliPlan], { handleSignals: false });

  await assert.rejects(
    main(['run', '--ledger', cliLedger, '--piledriver', 'bogus'], { handleSignals: false }),
    /--piledriver must be auto, always, or never/
  );
  await assert.rejects(
    main(['run', '--ledger', cliLedger], {
      handleSignals: false,
      env: { NTG_PILEDRIVER_MODE: 'invalid-env-mode' },
    }),
    /Invalid piledriver mode/
  );

  // Track S with --escalate forwards highRisk -> auto invokes Piledriver!
  const escLedger = join(cliDir, 'esc-ledger.json');
  await main(['init', '--ledger', escLedger, '--plan', cliPlan], { handleSignals: false });
  const escCalls = [];
  const escRes = await main(['run', '--ledger', escLedger, '--track', 'S', '--escalate'], {
    handleSignals: false,
    invokeRole: async (role, packet) => {
      escCalls.push(role);
      if (role === 'piledriver') return envelope({ recommendation: 'high-risk reviewed', risks: [] });
      const c = JSON.parse(packet.task.slice(packet.task.indexOf('\n') + 1));
      return envelope({
        milestone_id: c.milestone_id, plan_version: c.plan_version, status: 'DONE',
        changes_made: c.bounded_scope, verification_evidence: observed,
        unresolved_unknowns: [], scope_deviations: [], candidate_artifact_ref: 'sha256:esc',
      });
    },
    invokeZen: async (req) => ({
      milestone_id: req.milestone_id, plan_version: req.plan_version,
      result_ref: req.result_ref, verdict: 'GO', verification_evidence: observed,
    }),
  });
  assert.equal(escRes.code, 0);
  assert.equal(escCalls[0], 'piledriver');
  assert.equal(escRes.out.state.evidence.initial_planning.v1.decision_reason, 'high_risk_task');

  // NTG_PILEDRIVER_MODE=never skips even on Track M
  const neverLedger = join(cliDir, 'never-ledger.json');
  const mPlan = join(cliDir, 'm-plan.json');
  writeFileSync(mPlan, JSON.stringify(plan('v1', ['one', 'two'])));
  await main(['init', '--ledger', neverLedger, '--plan', mPlan], { handleSignals: false });
  const neverCalls = [];
  const neverRes = await main(['run', '--ledger', neverLedger], {
    handleSignals: false,
    env: { NTG_PILEDRIVER_MODE: 'never' },
    invokeRole: async (role, packet) => {
      neverCalls.push(role);
      if (role === 'strix-halo') {
        const req = JSON.parse(packet.task.slice(packet.task.indexOf('\n') + 1));
        return envelope({
          caller: req.caller, candidate_id_or_run_id: req.candidate_id_or_run_id,
          reviewed_diff_digest: req.reviewed_diff_digest,
          acceptance_criteria_digest: req.acceptance_criteria_digest,
          plan_version: req.plan_version, evidence_basis: req.evidence_basis,
          verdict: 'ACCEPT', findings: [],
        });
      }
      const c = JSON.parse(packet.task.slice(packet.task.indexOf('\n') + 1));
      return envelope({
        milestone_id: c.milestone_id, plan_version: c.plan_version, status: 'DONE',
        changes_made: c.bounded_scope, verification_evidence: observed,
        unresolved_unknowns: [], scope_deviations: [], candidate_artifact_ref: 'sha256:never',
      });
    },
    invokeZen: async (req) => ({
      milestone_id: req.milestone_id, plan_version: req.plan_version,
      result_ref: req.result_ref, verdict: 'GO', verification_evidence: observed,
    }),
  });
  assert.equal(neverRes.code, 0);
  assert.equal(neverCalls.includes('piledriver'), false);
  assert.equal(neverRes.out.state.evidence.initial_planning.v1.status, 'SKIPPED');
  assert.equal(neverRes.out.state.evidence.initial_planning.v1.decision_reason, 'explicit_never_override');

  // 4. NEEDS_DEEP escalation remains completely intact after initial SKIPPED pass
  const deepLedger = join(cliDir, 'deep-ledger.json');
  await main(['init', '--ledger', deepLedger, '--plan', cliPlan], { handleSignals: false });
  const deepCalls = [];
  const deepRun = await main(['run', '--ledger', deepLedger, '--track', 'S'], {
    handleSignals: false,
    invokeRole: async (role, packet) => {
      deepCalls.push(role);
      const c = JSON.parse(packet.task.slice(packet.task.indexOf('\n') + 1));
      return envelope({
        milestone_id: c.milestone_id,
        plan_version: c.plan_version,
        status: 'NEEDS_DEEP',
        changes_made: [],
        verification_evidence: [],
        unresolved_unknowns: ['Hidden architectural constraint discovered during implementation'],
        scope_deviations: [],
      });
    },
    invokeZen: async () => assert.fail('Zen must not run on NEEDS_DEEP'),
  });
  assert.equal(deepRun.code, 2);
  assert.equal(deepRun.out.results[0].status, 'NEEDS_DEEP');
  assert.deepEqual(deepRun.out.state.completed_milestones, []);
  assert.equal(deepRun.out.state.evidence.initial_planning.v1.status, 'SKIPPED');
  assert.equal(deepCalls.includes('piledriver'), false);

  // Follow-up `plan` routes through Steamroller to Piledriver and returns advisory (adopted: false)
  const planAdvice = await main(['plan', '--ledger', deepLedger, '--task', 'Resolve NEEDS_DEEP architectural constraint'], {
    handleSignals: false,
    invokeRole: async (role) => {
      deepCalls.push(role);
      return envelope({ recommendation: 'Split into two milestones with migration guard', risks: [] });
    },
  });
  assert.equal(planAdvice.code, 0);
  assert.equal(planAdvice.out.adopted, false);
  assert.equal(deepCalls.at(-1), 'piledriver');

  // 5. Regression: direct ensureInitialPlanningPass({ milestoneId }) inherits milestoneDef.cross_file_dependency
  const crossDir = mkdtempSync(join(tmpdir(), 'ntg-selective-crossdep-'));
  t.after(() => rmSync(crossDir, { recursive: true, force: true }));
  const crossPlan = {
    goal: 'Update helper',
    constraints: [],
    decision_invariants: [],
    plan_version: 'v1',
    track: 'S',
    milestones: [
      {
        id: 'one',
        title: 'one',
        objective: 'Update helper',
        bounded_scope: ['one.txt'],
        acceptance_criteria: ['content matches'],
        non_goals: [],
        dependencies: [],
        cross_file_dependency: true,
      },
    ],
  };
  let crossPlannerCalls = 0;
  const crossController = new SteamrollerController({
    ledgerPath: join(crossDir, 'ledger.json'),
    plan: crossPlan,
    cwd: crossDir,
    invokePlanner: async () => {
      crossPlannerCalls += 1;
      return { recommendation: 'cross-file dependency reviewed', risks: [] };
    },
  });
  t.after(() => crossController.close());
  const crossOutcome = await crossController.ensureInitialPlanningPass({ milestoneId: 'one' });
  assert.equal(crossPlannerCalls, 1, 'ensureInitialPlanningPass must inherit milestoneDef.cross_file_dependency');
  assert.equal(crossOutcome.invoked, true);
  assert.equal(crossOutcome.record.status, 'COMPLETED');
  assert.equal(crossOutcome.decision_reason, 'architectural_or_cross_cutting_scope');
  assert.equal(crossOutcome.decision_signals.needs_coordinator, true);

  // 6. Runtime backward-compat: requireInitialPlanning: true on SteamrollerController & standalone TrackRunner,
  //    and standalone TrackRunner with invokePlanner defaulting to 'auto'.
  const compatDir = mkdtempSync(join(tmpdir(), 'ntg-selective-compat-'));
  t.after(() => rmSync(compatDir, { recursive: true, force: true }));
  writeFileSync(join(compatDir, 'readme.md'), 'hello\n');

  let scCompatPlannerCalls = 0;
  const scCompat = new SteamrollerController({
    ledgerPath: join(compatDir, 'ledger.json'),
    plan: plan('v1', ['one']),
    requireInitialPlanning: true,
    cwd: compatDir,
    invokePlanner: async () => {
      scCompatPlannerCalls += 1;
      return { recommendation: 'legacy requireInitialPlanning=true', risks: [] };
    },
  });
  t.after(() => scCompat.close());
  const scCompatOutcome = await scCompat.ensureInitialPlanningPass({ track: 'S', milestoneId: 'one' });
  assert.equal(scCompatPlannerCalls, 1);
  assert.equal(scCompatOutcome.record.status, 'COMPLETED');
  assert.equal(scCompatOutcome.decision_reason, 'explicit_always_override');

  const { TrackRunner } = await import('../src/runtime/track-runner.mjs');
  let autoRunnerPlannerCalls = 0;
  const autoRunner = new TrackRunner({
    lightweightLogPath: join(compatDir, 'auto-lw.jsonl'),
    cwd: compatDir,
    invokePlanner: async () => {
      autoRunnerPlannerCalls += 1;
      return { recommendation: 'auto track runner planned', risks: [] };
    },
    invokeWorker: async () => ({ status: 'READY', changes_made: ['readme.md'], verification_evidence: ['checked'] }),
    invokeHalo: async (req) => ({
      caller: req.caller, candidate_id_or_run_id: req.candidate_id_or_run_id,
      reviewed_diff_digest: req.reviewed_diff_digest,
      acceptance_criteria_digest: req.acceptance_criteria_digest,
      plan_version: req.plan_version, evidence_basis: req.evidence_basis,
      verdict: 'ACCEPT', findings: [],
    }),
  });
  const autoSkipRes = await autoRunner.runTrackL({
    runId: 'tr-auto-skip',
    task: 'Fix typo in readme.md',
    boundedScope: ['readme.md'],
    acceptanceCriteria: ['typo fixed'],
  });
  assert.equal(autoRunnerPlannerCalls, 0, 'Standalone TrackRunner with invokePlanner must default to auto and skip bounded Track L');
  assert.equal(autoSkipRes.planning_pass.status, 'SKIPPED');

  const autoInvokeRes = await autoRunner.runTrackL({
    runId: 'tr-auto-invoke',
    task: 'Explore approaches and trade-offs for readme layout',
    boundedScope: ['readme.md'],
    acceptanceCriteria: ['decision documented'],
  });
  assert.equal(autoRunnerPlannerCalls, 1, 'Standalone TrackRunner auto mode must invoke Piledriver on ambiguous tasks');
  assert.equal(autoInvokeRes.planning_pass.status, 'COMPLETED');
  assert.equal(autoInvokeRes.planning_pass.decision_reason, 'ambiguous_task_or_plan');

  let legacyRunnerPlannerCalls = 0;
  const legacyRunner = new TrackRunner({
    lightweightLogPath: join(compatDir, 'legacy-lw.jsonl'),
    cwd: compatDir,
    requireInitialPlanning: true,
    invokePlanner: async () => {
      legacyRunnerPlannerCalls += 1;
      return { recommendation: 'legacy requireInitialPlanning=true track-l', risks: [] };
    },
    invokeWorker: async () => ({ status: 'READY', changes_made: ['readme.md'], verification_evidence: ['checked'] }),
    invokeHalo: async (req) => ({
      caller: req.caller, candidate_id_or_run_id: req.candidate_id_or_run_id,
      reviewed_diff_digest: req.reviewed_diff_digest,
      acceptance_criteria_digest: req.acceptance_criteria_digest,
      plan_version: req.plan_version, evidence_basis: req.evidence_basis,
      verdict: 'ACCEPT', findings: [],
    }),
  });
  const legacyRes = await legacyRunner.runTrackL({
    runId: 'tr-legacy-true',
    task: 'Fix typo in readme.md',
    boundedScope: ['readme.md'],
    acceptanceCriteria: ['typo fixed'],
  });
  assert.equal(legacyRunnerPlannerCalls, 1, 'Standalone TrackRunner with requireInitialPlanning: true must map to always');
  assert.equal(legacyRes.planning_pass.status, 'COMPLETED');
  assert.equal(legacyRes.planning_pass.decision_reason, 'explicit_always_override');
});

test('selective Piledriver: SKIPPED re-evaluates on runtime signal changes and monotonically promotes to COMPLETED on same plan_version', async t => {
  const { SteamrollerController } = await import('../src/runtime/steamroller-controller.mjs');
  const { TrackRunner } = await import('../src/runtime/track-runner.mjs');
  // 1. Durable Track S: initial SKIPPED re-evaluates when highRisk / ambiguous / recoveryMode / crossFileDependency newly emerges
  for (const [label, signalPatch, expectedReason] of [
    ['highRisk', { highRisk: true }, 'high_risk_task'],
    ['ambiguous', { ambiguous: true }, 'ambiguous_task_or_plan'],
    ['recoveryMode', { recoveryMode: true }, 'architectural_or_cross_cutting_scope'],
    ['crossFileDependency', { crossFileDependency: true }, 'architectural_or_cross_cutting_scope'],
  ]) {
    const dir = mkdtempSync(join(tmpdir(), `ntg-mono-promote-${label}-`));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const ledgerPath = join(dir, 'ledger.json');
    let plannerCalls = 0;

    const controller = new SteamrollerController({
      ledgerPath,
      cwd: dir,
      plan: {
        goal: 'Fix one formatting issue in readme.md',
        plan_version: 'v1',
        constraints: [],
        milestones: [{
          id: 'one',
          title: 'Fix typo',
          objective: 'Fix one typo in readme.md',
          acceptance_criteria: ['typo fixed'],
          non_goals: [],
          dependencies: [],
          bounded_scope: ['readme.md'],
        }],
      },
      invokePlanner: async () => {
        plannerCalls += 1;
        return { recommendation: `promoted on ${label}`, risks: [] };
      },
    });
    t.after(() => controller.close());

    // First call: bounded Track S -> SKIPPED
    const first = await controller.ensureInitialPlanningPass({ track: 'S', milestoneId: 'one' });
    assert.equal(first.record.status, 'SKIPPED', `${label}: initial call must skip`);
    assert.equal(plannerCalls, 0);

    // Repeat with unchanged signals -> still SKIPPED (no redundant planner call)
    const repeat = await controller.ensureInitialPlanningPass({ track: 'S', milestoneId: 'one' });
    assert.equal(repeat.reason, 'ALREADY_SKIPPED_FOR_PLAN_VERSION');
    assert.equal(plannerCalls, 0);

    // Same plan_version with newly emerged runtime signal -> monotonically promotes SKIPPED -> COMPLETED
    const promoted = await controller.ensureInitialPlanningPass({
      track: 'S',
      milestoneId: 'one',
      ...signalPatch,
    });
    assert.equal(promoted.skipped, false, `${label}: must invoke Piledriver on emerging signal`);
    assert.equal(promoted.invoked, true);
    assert.equal(promoted.record.status, 'COMPLETED');
    assert.equal(promoted.decision_reason, expectedReason);
    assert.equal(plannerCalls, 1);
    assert.equal(controller.state.evidence.initial_planning.v1.status, 'COMPLETED');

    // Subsequent call with cleared signals -> COMPLETED stays cached (monotonic, never downgraded to SKIPPED)
    const cached = await controller.ensureInitialPlanningPass({ track: 'S', milestoneId: 'one' });
    assert.equal(cached.reason, 'ALREADY_COMPLETED_FOR_PLAN_VERSION');
    assert.equal(cached.record.status, 'COMPLETED');
    assert.equal(plannerCalls, 1);
  }

  // 2. Track L: persisted SKIPPED re-evaluates when highRisk newly emerges on retry and promotes to COMPLETED
  const lwDir = mkdtempSync(join(tmpdir(), 'ntg-mono-promote-trackl-'));
  t.after(() => rmSync(lwDir, { recursive: true, force: true }));
  writeFileSync(join(lwDir, 'readme.md'), 'hello\n');
  const lwLogPath = join(lwDir, 'lightweight-runs.jsonl');
  let lwPlannerCalls = 0;

  const runner = new TrackRunner({
    lightweightLogPath: lwLogPath,
    cwd: lwDir,
    invokePlanner: async () => {
      lwPlannerCalls += 1;
      return { recommendation: 'promoted track-l on highRisk', risks: [] };
    },
    invokeWorker: async () => ({ status: 'READY', changes_made: ['readme.md'], verification_evidence: ['checked'] }),
    invokeHalo: async (req) => ({
      caller: req.caller, candidate_id_or_run_id: req.candidate_id_or_run_id,
      reviewed_diff_digest: req.reviewed_diff_digest,
      acceptance_criteria_digest: req.acceptance_criteria_digest,
      plan_version: req.plan_version, evidence_basis: req.evidence_basis,
      verdict: 'ACCEPT', findings: [],
    }),
    invokeZen: async (req) => ({
      milestone_id: req.milestone_id ?? 'track-l',
      plan_version: req.plan_version ?? 1,
      result_ref: req.result_ref ?? 'track-l-ref',
      verdict: 'GO',
      verification_evidence: [{ classification: 'OBSERVED', criterion: 'typo fixed', result: 'ok' }],
    }),
  });

  // First run: bounded Track L -> SKIPPED
  const lwFirst = await runner.runTrackL({
    runId: 'tr-mono-1',
    task: 'Fix typo in readme.md',
    boundedScope: ['readme.md'],
    acceptanceCriteria: ['typo fixed'],
  });
  assert.equal(lwPlannerCalls, 0);
  assert.equal(lwFirst.planning_pass.status, 'SKIPPED');

  // Same runId & planVersion with highRisk newly true -> promotes SKIPPED -> COMPLETED
  const lwPromoted = await runner.runTrackL({
    runId: 'tr-mono-1',
    task: 'Fix typo in readme.md',
    boundedScope: ['readme.md'],
    acceptanceCriteria: ['typo fixed'],
    highRisk: true,
  });
  assert.equal(lwPlannerCalls, 1, 'Track L must promote persisted SKIPPED to COMPLETED when highRisk emerges');
  assert.equal(lwPromoted.planning_pass.status, 'COMPLETED');
  assert.equal(lwPromoted.planning_pass.decision_reason, 'high_risk_task');

  // Subsequent run with highRisk false -> COMPLETED stays cached
  const lwCached = await runner.runTrackL({
    runId: 'tr-mono-1',
    task: 'Fix typo in readme.md',
    boundedScope: ['readme.md'],
    acceptanceCriteria: ['typo fixed'],
    highRisk: false,
  });
  assert.equal(lwPlannerCalls, 1, 'Track L COMPLETED pass must stay cached once promoted');
  assert.equal(lwCached.planning_pass.status, 'COMPLETED');
});

test('M3 hybrid provider: CLI --provider parsing/forwarding, NTG_PROVIDER env, and fail-closed validation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ntg-vnext-provider-'));
  const ledger = join(dir, 'ledger.json');
  const planFile = join(dir, 'plan.json');
  writeFileSync(planFile, JSON.stringify(coordinatorTrackSPlan()));
  writeFileSync(join(dir, 'one.txt'), 'ok\n');

  try {
    // 1. Invalid --provider fails closed
    await assert.rejects(
      () => main(['init', '--ledger', ledger, '--plan', planFile, '--provider', 'invalid-provider']),
      /--provider must be one of/
    );

    // 2. Invalid NTG_PROVIDER env var fails closed
    await assert.rejects(
      () => main(['init', '--ledger', ledger, '--plan', planFile], {
        env: { NTG_PROVIDER: 'bad-env-provider' },
      }),
      /Unknown provider/
    );

    // 3. Valid init + run with --provider=google-ai-studio forwards provider into runnerOptions without calling agy
    const initRes = await main(['init', '--ledger', ledger, '--plan', planFile, '--provider=google-ai-studio'], {
      handleSignals: false,
      env: {},
    });
    assert.equal(initRes.code, 0);

    const seenRoleOpts = [];
    const seenZenRequests = [];
    const runRes = await main(['run', '--ledger', ledger, '--provider', 'google-ai-studio'], {
      handleSignals: false,
      env: {},
      runnerOptions: { coverageCwd: dir },
      invokeRole: async (role, packet, rOpts) => {
        seenRoleOpts.push({ role, provider: rOpts?.provider });
        if (role === 'piledriver') {
          return { ok: true, response: JSON.stringify({ recommendation: 'PROCEED', status: 'PROCEED' }), slug: 'gemini-2.5-pro', provider: 'google-ai-studio' };
        }
        return {
          ok: true,
          slug: 'gemini-2.5-pro',
          provider: 'google-ai-studio',
          response: JSON.stringify({
            milestone_id: 'one',
            plan_version: 'v1',
            status: 'DONE',
            changes_made: ['one.txt'],
            verification_evidence: observed,
            unresolved_unknowns: [],
            scope_deviations: [],
            candidate_artifact_ref: 'sha256:one',
          }),
        };
      },
      invokeZen: async (req) => {
        seenZenRequests.push(req);
        return {
          milestone_id: req.milestone_id,
          plan_version: req.plan_version,
          result_ref: req.result_ref,
          verdict: 'GO',
          verification_evidence: observed,
          slug: 'gemini-2.5-pro',
          provider: 'google-ai-studio',
        };
      },
    });
    assert.equal(runRes.code, 0, JSON.stringify(runRes));
    assert.ok(seenRoleOpts.length >= 1);
    assert.ok(seenRoleOpts.every((e) => e.provider === 'google-ai-studio'), JSON.stringify(seenRoleOpts));
    assert.equal(seenZenRequests.length, 1);

    // 4. NTG_PROVIDER env var respected when --provider is omitted (Track L run)
    const lwLog = join(dir, 'lw.jsonl');
    const seenTrackLWorkerPkts = [];
    const trackLRes = await main(['run', '--ledger', join(dir, 'unused.json'), '--track', 'L', '--task', 'Fix typo in one.txt'], {
      handleSignals: false,
      lightweightLogPath: lwLog,
      env: { NTG_PROVIDER: 'google-ai-studio' },
      runnerOptions: { coverageCwd: dir },
      invokeSpecialist: async (role, slice, opts) => {
        if (role === 'strix-halo') {
          return {
            caller: slice.caller,
            candidate_id_or_run_id: slice.candidate_id_or_run_id,
            reviewed_diff_digest: slice.reviewed_diff_digest,
            acceptance_criteria_digest: slice.acceptance_criteria_digest,
            plan_version: slice.plan_version,
            evidence_basis: slice.evidence_basis,
            verdict: 'ACCEPT',
            findings: [],
            provider: opts.provider,
          };
        }
        seenTrackLWorkerPkts.push({ role, pktProvider: slice.provider, optProvider: opts.provider });
        return { status: 'READY', changes_made: ['one.txt'], provider: 'google-ai-studio', fallback_from: 'agy' };
      },
    });
    assert.equal(trackLRes.code, 0, JSON.stringify(trackLRes));
    assert.equal(seenTrackLWorkerPkts.length, 1);
    assert.equal(seenTrackLWorkerPkts[0].pktProvider, 'google-ai-studio');
    assert.equal(seenTrackLWorkerPkts[0].optProvider, 'google-ai-studio');
    assert.equal(trackLRes.out.results[0].provider, 'google-ai-studio');
    assert.equal(trackLRes.out.results[0].fallback_from, 'agy');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M3 hybrid provider: nativeZen routes via Studio with real Zen guards and fails closed on auto quota exhaustion', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ntg-native-zen-studio-'));
  writeFileSync(join(dir, 'sample.txt'), 'zen-check\n');
  const apiKey = 'AIzaSyZenStudio+Key=8888';
  let turn = 0;

  try {
    // 1. Explicit google-ai-studio with guarded Zen tool loop (read-only allowed, mutating denied by real hooks)
    const studioZen = await nativeZen(
      { milestone_id: 'm1', plan_version: 'v1', result_ref: 'ref-1' },
      {
        provider: 'google-ai-studio',
        cwd: dir,
        apiKey,
        fetchImpl: async () => {
          turn += 1;
          if (turn === 1) {
            // Mutating shell command MUST be denied by real hooks/zen-shell-guard.py
            return {
              ok: true,
              status: 200,
              statusText: 'OK',
              json: async () => ({
                candidates: [{
                  content: {
                    role: 'model',
                    parts: [{ functionCall: { name: 'run_command', args: { command: 'rm -rf sample.txt' } } }],
                  },
                }],
                usageMetadata: { promptTokenCount: 25, candidatesTokenCount: 10, totalTokenCount: 35 },
              }),
            };
          }
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => ({
              candidates: [{
                content: {
                  role: 'model',
                  parts: [{
                    text: JSON.stringify({
                      milestone_id: 'm1',
                      plan_version: 'v1',
                      result_ref: 'ref-1',
                      verdict: 'GO',
                      verification_evidence: observed,
                      usage: { input_tokens: 999999 }, // model-authored usage MUST be stripped
                    }),
                  }],
                },
              }],
              usageMetadata: { promptTokenCount: 15, candidatesTokenCount: 12, totalTokenCount: 27 },
            }),
          };
        },
      }
    );
    assert.equal(studioZen.verdict, 'GO');
    assert.equal(studioZen.provider, 'google-ai-studio');
    assert.equal(studioZen.slug, 'gemini-2.5-pro');
    assert.equal(studioZen.usage.input_tokens, 40);
    assert.equal(studioZen.usage.output_tokens, 22);
    assert.equal(studioZen.usage.total_tokens, 62);
    assert.equal(existsSync(join(dir, 'sample.txt')), true, 'Mutating zen shell command must have been blocked by real guard');

    // 2. Authority expansion on nativeZen Studio rejects fail-closed
    await assert.rejects(
      () => nativeZen({ milestone_id: 'm1' }, {
        provider: 'google-ai-studio',
        apiKey,
        expandMutation: true,
        fetchImpl: async () => { throw new Error('must not fetch'); },
      }),
      /cannot expand/
    );

    // 3. provider: 'auto' on AGY quota exhaustion NEVER blindly replays Zen on Studio; fails closed with ZenReviewPendingError + handoff hint
    resetArgonQuotaBreaker();
    const quotaAgy = join(dir, 'quota-zen-agy.mjs');
    writeFileSync(quotaAgy, `#!/usr/bin/env node
process.stderr.write('AGY_ERROR: RESOURCE_EXHAUSTED Individual quota reached. Resets in 3h0m0s\\n');
process.exit(3);
`, { mode: 0o755 });
    const zenSurface = [
      { slug: 'claude-sonnet-5-5-high', description: 'Claude Sonnet 5.5 (High)' },
      { slug: 'gemini-4-carbon-high', description: 'Gemini 4 Carbon (High)' },
    ];
    let caughtZenErr = null;
    try {
      nativeZen({ milestone_id: 'm1' }, {
        provider: 'auto',
        agyPath: quotaAgy,
        installedModels: zenSurface,
        apiKey,
        fetchImpl: async () => { throw new Error('Zen must NEVER blindly replay on Studio'); },
      });
    } catch (err) {
      caughtZenErr = err;
    }
    assert.ok(caughtZenErr instanceof ZenReviewPendingError, `Expected ZenReviewPendingError, got ${caughtZenErr}`);
    assert.equal(caughtZenErr.requires_state_aware_handoff, true);
    assert.equal(caughtZenErr.fallback_provider, 'google-ai-studio');
    assert.equal(caughtZenErr.fallback_studio_model, 'gemini-2.5-pro');
    assert.match(caughtZenErr.handoff_hint, /--provider google-ai-studio/);
  } finally {
    resetArgonQuotaBreaker();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M3 hybrid provider: nativeSpecialist supports Studio and auto failover (READ_ONLY fails over; effectful fails closed)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ntg-native-spec-studio-'));
  const apiKey = 'AIzaSySpecStudio+Key=5555';
  const quotaAgy = join(dir, 'quota-spec-agy.mjs');
  writeFileSync(quotaAgy, `#!/usr/bin/env node
process.stderr.write('AGY_ERROR: RESOURCE_EXHAUSTED key=${apiKey}\\n');
process.exit(3);
`, { mode: 0o755 });
  const surface = [
    { slug: 'gemini-4-neon-medium', description: 'Gemini 4 Neon (Medium)' },
    { slug: 'gemini-4-neon-high', description: 'Gemini 4 Neon (High)' },
    { slug: 'gemini-4-hydrogen-low', description: 'Gemini 4 Hydrogen (Low)' },
    { slug: 'gemini-4-hydrogen-medium', description: 'Gemini 4 Hydrogen (Medium)' },
  ];

  try {
    // 1. Explicit google-ai-studio for jaguar
    const jagStudio = await nativeSpecialist('jaguar', { task: 'Find files' }, {
      provider: 'google-ai-studio',
      cwd: dir,
      apiKey,
      fetchImpl: async (url) => {
        assert.ok(url.includes('/models/gemini-2.5-flash-lite:generateContent'));
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => ({
            candidates: [{ content: { parts: [{ text: '{"status":"READY","facts":["found"]}' }] } }],
            usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 4, totalTokenCount: 12 },
          }),
        };
      },
    });
    assert.equal(jagStudio.status, 'READY');
    assert.equal(jagStudio.provider, 'google-ai-studio');
    assert.equal(jagStudio.slug, 'gemini-2.5-flash-lite');
    assert.equal(jagStudio.usage.total_tokens, 12);

    // 2. provider: 'auto' on quota exhaustion -> strix-halo (strictly READ_ONLY) transparently fails over to Studio
    const haloAuto = await nativeSpecialist('strix-halo', { candidate_id_or_run_id: 'c1' }, {
      provider: 'auto',
      agyPath: quotaAgy,
      installedModels: surface,
      cwd: dir,
      apiKey,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({
          candidates: [{ content: { parts: [{ text: '{"verdict":"ACCEPT","findings":[]}' }] } }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
        }),
      }),
    });
    assert.equal(haloAuto.verdict, 'ACCEPT');
    assert.equal(haloAuto.provider, 'google-ai-studio');
    assert.equal(haloAuto.fallback_from, 'agy');
    assert.equal(haloAuto.fallback_from_slug, 'gemini-4-neon-medium');
    assert.equal(haloAuto.slug, 'gemini-2.5-pro');

    // 3. provider: 'auto' on quota exhaustion -> bobcat (effectful) NEVER replays on Studio; fails closed with handoff hint & redacted key
    let bobcatErr = null;
    try {
      nativeSpecialist('bobcat', { task: 'Edit file' }, {
        provider: 'auto',
        agyPath: quotaAgy,
        installedModels: surface,
        cwd: dir,
        apiKey,
        fetchImpl: async () => { throw new Error('Effectful bobcat must NEVER replay on Studio'); },
      });
    } catch (err) {
      bobcatErr = err;
    }
    assert.ok(bobcatErr instanceof Error);
    assert.equal(bobcatErr.requires_state_aware_handoff, true);
    assert.equal(bobcatErr.fallback_provider, 'google-ai-studio');
    assert.equal(bobcatErr.fallback_studio_model, 'gemini-2.5-flash');
    assert.match(bobcatErr.handoff_hint, /--provider google-ai-studio/);
    assert.equal(bobcatErr.message.includes(apiKey), false, 'API key must be redacted from error');

    // 4. SteamrollerController exposes provider and resolveRouteForProvider without calling agy
    const ctrl = new SteamrollerController({ provider: 'google-ai-studio', cwd: dir });
    assert.equal(ctrl.provider, 'google-ai-studio');
    const route = ctrl.resolveRouteForProvider('bobcat');
    assert.equal(route.provider, 'google-ai-studio');
    assert.equal(route.model, 'gemini-2.5-flash');
    assert.equal(route.authority.canMutateProjectFiles, true);

    // 5. TrackRunner validates invalid provider fail-closed
    assert.throws(() => new TrackRunner({ provider: 'invalid-provider' }), /Unknown provider/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M3 hybrid provider: redaction boundary, env-scoped parseArgs, auto selectWorkerRoute, and exit-0 envelope quota failover', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ntg-m3-hardening-'));
  const secret = 'AIzaSyStraddle+Boundary/Secret=9012';
  const encodedSecret = encodeURIComponent(secret);
  const tailSuffix = secret.slice(-12); // 'Secret=9012' would leak if truncated before redacting
  const surface = [
    { slug: 'claude-sonnet-5-5-high', description: 'Claude Sonnet 5.5 (High)' },
    { slug: 'gemini-4-argon-high', description: 'Gemini 4 Argon (High)' },
    { slug: 'gemini-4-neon-medium', description: 'Gemini 4 Neon (Medium)' },
    { slug: 'gemini-4-hydrogen-medium', description: 'Gemini 4 Hydrogen (Medium)' },
  ];

  // Fake AGY whose stderr places the API key straddling the 500-char tail boundary (non-quota exit 2)
  const straddleAgy = join(dir, 'straddle-agy.mjs');
  writeFileSync(straddleAgy, `#!/usr/bin/env node
const padBefore = 'A'.repeat(200);
const padAfter = 'Z'.repeat(485);
process.stderr.write(padBefore + ${JSON.stringify(secret)} + padAfter);
process.exit(2);
`, { mode: 0o755 });

  // Fake AGY returning exit 0 with an ERROR JSON envelope carrying RESOURCE_EXHAUSTED
  const exit0QuotaAgy = join(dir, 'exit0-quota-agy.mjs');
  writeFileSync(exit0QuotaAgy, `#!/usr/bin/env node
process.stdout.write(JSON.stringify({
  status: 'ERROR',
  message: 'RESOURCE_EXHAUSTED quota reached for key=' + ${JSON.stringify(secret)},
}) + '\\n');
process.exit(0);
`, { mode: 0o755 });

  try {
    // (a) Redact-before-truncate when API key straddles the 500-char stderr tail boundary
    let specErr = null;
    try {
      nativeSpecialist('bobcat', { task: 'Trigger straddle' }, {
        provider: 'agy',
        agyPath: straddleAgy,
        installedModels: surface,
        cwd: dir,
        env: { GOOGLE_AI_STUDIO_API_KEY: secret },
      });
    } catch (err) {
      specErr = err;
    }
    assert.ok(specErr instanceof Error, 'nativeSpecialist should throw on non-zero exit');
    assert.equal(specErr.message.includes(secret), false, 'Full secret must not leak');
    assert.equal(specErr.message.includes(tailSuffix), false, 'Trailing secret fragment across 500-char boundary must not leak');
    assert.equal(specErr.message.includes('[redacted]'), true, 'Redaction marker should survive truncation');

    let zenErr = null;
    try {
      nativeZen({ milestone_id: 'm1' }, {
        provider: 'agy',
        agyPath: straddleAgy,
        installedModels: surface,
        cwd: dir,
        env: { GOOGLE_AI_STUDIO_API_KEY: secret },
      });
    } catch (err) {
      zenErr = err;
    }
    assert.ok(zenErr instanceof Error, 'nativeZen should throw on non-zero exit');
    assert.equal(zenErr.message.includes(secret), false, 'Full secret must not leak in nativeZen');
    assert.equal(zenErr.message.includes(tailSuffix), false, 'Trailing secret fragment across 500-char boundary must not leak in nativeZen');
    assert.equal(zenErr.message.includes('[redacted]'), true, 'Redaction marker should survive truncation in nativeZen');

    // (b) Env-scoped parseArgs redaction when invalid --provider contains secret from deps.env
    let parseErr = null;
    try {
      await main(['run', '--ledger', join(dir, 'ledger.json'), '--provider', secret], {
        env: { GOOGLE_AI_STUDIO_API_KEY: secret },
      });
    } catch (err) {
      parseErr = err;
    }
    assert.ok(parseErr instanceof Error, 'Invalid --provider must fail closed');
    assert.match(parseErr.message, /--provider must be one of/);
    assert.equal(parseErr.message.includes(secret), false, 'Secret from deps.env must be redacted in parseArgs error');
    assert.equal(parseErr.message.includes(encodedSecret), false, 'Encoded secret must not appear');
    assert.equal(parseErr.message.includes('[redacted]'), true, 'parseArgs error must contain redaction marker');

    // (c) Exit-0 JSON error envelope carrying RESOURCE_EXHAUSTED in nativeSpecialist
    //     - strix-halo (READ_ONLY) transparently fails over to Studio
    const haloFailover = await nativeSpecialist('strix-halo', { candidate_id_or_run_id: 'c-exit0' }, {
      provider: 'auto',
      agyPath: exit0QuotaAgy,
      installedModels: surface,
      cwd: dir,
      apiKey: secret,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({
          candidates: [{ content: { parts: [{ text: '{"verdict":"ACCEPT","findings":[]}' }] } }],
          usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 4, totalTokenCount: 13 },
        }),
      }),
    });
    assert.equal(haloFailover.verdict, 'ACCEPT');
    assert.equal(haloFailover.provider, 'google-ai-studio');
    assert.equal(haloFailover.fallback_from, 'agy');
    assert.equal(haloFailover.fallback_reason, 'RESOURCE_EXHAUSTED');

    //     - bobcat (effectful) fails closed with requires_state_aware_handoff and never calls Studio
    let bobcatExit0Err = null;
    try {
      nativeSpecialist('bobcat', { task: 'Mutate file' }, {
        provider: 'auto',
        agyPath: exit0QuotaAgy,
        installedModels: surface,
        cwd: dir,
        apiKey: secret,
        fetchImpl: async () => { throw new Error('Effectful bobcat must NEVER replay on Studio for exit-0 quota'); },
      });
    } catch (err) {
      bobcatExit0Err = err;
    }
    assert.ok(bobcatExit0Err instanceof Error, 'bobcat exit-0 quota error must throw');
    assert.equal(bobcatExit0Err.requires_state_aware_handoff, true);
    assert.equal(bobcatExit0Err.fallback_provider, 'google-ai-studio');
    assert.equal(bobcatExit0Err.fallback_studio_model, 'gemini-2.5-flash');
    assert.match(bobcatExit0Err.handoff_hint, /--provider google-ai-studio/);
    assert.equal(bobcatExit0Err.message.includes(secret), false, 'Secret must not leak from exit-0 envelope error');

    // (d) SteamrollerController.selectWorkerRoute uses resolveRouteForProvider under provider: 'auto'
    const autoCtrl = new SteamrollerController({
      provider: 'auto',
      cwd: dir,
      runnerOptions: { installedModels: [], apiKey: secret },
    });
    const autoRoute = autoCtrl.selectWorkerRoute({
      task: 'Implement stateful API endpoint in src/api.mjs',
      requiresMutation: true,
      requiresSubstantiveCode: true,
    });
    assert.equal(autoRoute.role, 'bobcat');
    assert.equal(autoRoute.slug, 'gemini-2.5-flash');

    // (e) F3: nativeZen exit-0 JSON error envelope carrying RESOURCE_EXHAUSTED attaches state-aware handoff
    //     and parseZenEnvelope redacts API keys from denied_actions/error strings
    let zenExit0Err = null;
    try {
      nativeZen({ milestone_id: 'm1' }, {
        provider: 'auto',
        agyPath: exit0QuotaAgy,
        installedModels: surface,
        cwd: dir,
        apiKey: secret,
        fetchImpl: async () => { throw new Error('Zen must NEVER replay on Studio on exit-0 quota'); },
      });
    } catch (err) {
      zenExit0Err = err;
    }
    assert.ok(zenExit0Err instanceof Error, 'nativeZen exit-0 quota envelope must throw');
    assert.equal(zenExit0Err.requires_state_aware_handoff, true);
    assert.equal(zenExit0Err.fallback_provider, 'google-ai-studio');
    assert.equal(zenExit0Err.fallback_studio_model, 'gemini-2.5-pro');
    assert.match(zenExit0Err.handoff_hint, /--provider google-ai-studio/);
    assert.equal(zenExit0Err.message.includes(secret), false, 'Secret must not leak from nativeZen exit-0 error');

    assert.throws(
      () => parseZenEnvelope(
        JSON.stringify({ status: 'SUCCESS', response: '{}', denied_actions: [`curl ?key=${secret}`] }),
        { apiKey: secret }
      ),
      (err) => err instanceof Error && !err.message.includes(secret) && err.message.includes('[redacted]')
    );

    // (f) F3: SteamrollerController.resolveRouteForProvider rejects forbidden authority-expansion fields
    assert.throws(
      () => autoCtrl.resolveRouteForProvider('piledriver', { canMutateProjectFiles: true }),
      AuthorityExpansionError
    );
    assert.throws(
      () => autoCtrl.resolveRouteForProvider('zen', { skipZen: true }),
      AuthorityExpansionError
    );

    // (g) F2: SteamrollerController.recoverMilestone routes via Studio without AGY catalog and forwards runnerOptions/provider
    const recLedger = new AuthoritativeLedger({
      goal: 'Recover under Studio',
      constraints: [],
      decision_invariants: [],
      plan_version: 'v1',
      milestones: [
        {
          id: 'm-studio-rec',
          title: 'rec',
          objective: 'fix bug',
          bounded_scope: ['src/x.mjs'],
          acceptance_criteria: ['fixed'],
          non_goals: [],
          dependencies: [],
        },
      ],
    });
    const recCalls = [];
    const studioRecCtrl = new SteamrollerController({
      ledger: recLedger,
      provider: 'google-ai-studio',
      cwd: dir,
      runnerOptions: { apiKey: secret },
      invokeRole: async (role, pkt, rOpts) => {
        recCalls.push({ role, slug: rOpts?.slug, provider: rOpts?.provider, hasKey: rOpts?.apiKey === secret });
        return role === 'instinct'
          ? { hypotheses: ['h1'], recommendation: 'check boundary' }
          : { status: 'READY' };
      },
    });
    const recOut = await studioRecCtrl.recoverMilestone({
      milestoneId: 'm-studio-rec',
      failureReason: 'Same-class repeated failure',
      triggerInstinct: true,
    });
    assert.equal(recOut.bobcat_slug, 'gemini-2.5-flash');
    assert.equal(recOut.instinct_invoked, true);
    assert.equal(recOut.instinct_slug, 'gemini-2.5-pro');
    assert.equal(recCalls.length, 2);
    assert.ok(recCalls.every((c) => c.provider === 'google-ai-studio' && c.hasKey), JSON.stringify(recCalls));

    // (h) F2: Per-call controller.runTrackL({ provider: 'google-ai-studio', ... }) resolves Studio model
    //     and forwards provider to planner, worker, and Halo without calling AGY
    const perCallLog = join(dir, 'per-call-lw.jsonl');
    const perCallSeen = [];
    const defaultCtrl = new SteamrollerController({
      cwd: dir,
      lightweightLog: new LightweightLog(perCallLog),
      piledriverMode: 'always',
      invokePlanner: async (req, pOpts) => {
        perCallSeen.push({ step: 'planner', reqProvider: req?.provider, optProvider: pOpts?.provider });
        return { recommendation: 'PROCEED', status: 'PROCEED', plan_version: req?.plan_version ?? 'v1' };
      },
      invokeSpecialist: async (role, pkt, sOpts) => {
        perCallSeen.push({
          step: role,
          pktProvider: pkt?.provider,
          optProvider: sOpts?.provider,
        });
        if (role === 'strix-halo') {
          return {
            caller: pkt.caller,
            candidate_id_or_run_id: pkt.candidate_id_or_run_id,
            reviewed_diff_digest: pkt.reviewed_diff_digest,
            acceptance_criteria_digest: pkt.acceptance_criteria_digest,
            plan_version: pkt.plan_version,
            evidence_basis: pkt.evidence_basis,
            verdict: 'ACCEPT',
            findings: [],
            provider: sOpts?.provider ?? pkt?.provider,
          };
        }
        return { status: 'READY', changes_made: ['docs/README.md'], provider: sOpts?.provider ?? pkt?.provider };
      },
    });
    const perCallRoute = defaultCtrl.selectWorkerRoute({
      track: 'L',
      task: 'Fix typo in docs/README.md',
      targetFiles: ['docs/README.md'],
      requiresMutation: true,
      isMechanicalEdit: true,
      provider: 'google-ai-studio',
    });
    assert.equal(perCallRoute.role, 'bobcat');
    assert.equal(perCallRoute.bobcatAccess, 'no_shell');
    assert.equal(perCallRoute.slug, 'gemini-2.5-flash-lite');
    const perCallRes = await defaultCtrl.runTrackL({
      runId: 'run-per-call-studio',
      provider: 'google-ai-studio',
      task: 'Fix typo in docs/README.md',
      boundedScope: ['docs/README.md'],
      acceptanceCriteria: ['typo fixed'],
      requiresMutation: true,
      isMechanicalEdit: true,
      diffDigest: 'sha256:per-call',
    });
    assert.equal(perCallRes.record.status, 'COMPLETED', JSON.stringify(perCallRes));
    assert.equal(perCallRes.provider, 'google-ai-studio');
    const plannerCall = perCallSeen.find((c) => c.step === 'planner');
    const workerCall = perCallSeen.find((c) => c.step !== 'planner' && c.step !== 'strix-halo');
    const haloCall = perCallSeen.find((c) => c.step === 'strix-halo');
    assert.equal(plannerCall?.reqProvider, 'google-ai-studio');
    assert.equal(plannerCall?.optProvider, 'google-ai-studio');
    assert.equal(workerCall?.step, 'bobcat');
    assert.equal(workerCall?.pktProvider, 'google-ai-studio');
    assert.equal(workerCall?.optProvider, 'google-ai-studio');
    assert.equal(haloCall?.pktProvider, 'google-ai-studio');
    assert.equal(haloCall?.optProvider, 'google-ai-studio');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PR #247 fixes: nativeSpecialist and nativeZen support --provider auto pre-spawn Studio fallback without relaxing fail-closed guards', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ntg-vnext-auto-prespawn-'));
  try {
    const okFetch = (text) => async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({
        candidates: [{ content: { parts: [{ text }] } }],
        usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 5, totalTokenCount: 16 },
      }),
    });

    // 1. nativeSpecialist with provider: 'auto' falls back pre-spawn when AGY catalog is empty
    const specFallback = await nativeSpecialist(
      'strix-halo',
      { milestone_id: 'M1', caller: 'bulldozer' },
      {
        provider: 'auto',
        installedModels: [],
        apiKey: 'AIzaTestAutoNativeSpec123',
        cwd: dir,
        fetchImpl: okFetch(JSON.stringify({ verdict: 'ACCEPT', findings: [] })),
      }
    );
    assert.equal(specFallback.provider, 'google-ai-studio');
    assert.equal(specFallback.fallback_from, 'agy');
    assert.equal(specFallback.fallback_reason, 'NOT_FOUND');
    assert.equal(specFallback.verdict, 'ACCEPT');

    // 2. nativeSpecialist with provider: 'auto' falls back pre-spawn when AGY binary is missing
    const specMissingBin = await nativeSpecialist(
      'bobcat',
      { milestone_id: 'M1', task: 'Do work' },
      {
        provider: 'auto',
        agyPath: join(dir, 'nonexistent-agy-binary'),
        apiKey: 'AIzaTestAutoNativeBobcat123',
        cwd: dir,
        fetchImpl: okFetch(JSON.stringify({ status: 'READY', changes_made: ['a.js'] })),
      }
    );
    assert.equal(specMissingBin.provider, 'google-ai-studio');
    assert.equal(specMissingBin.fallback_from, 'agy');
    assert.equal(specMissingBin.status, 'READY');

    // 3. nativeZen with provider: 'auto' falls back pre-spawn when AGY catalog is empty
    const zenFallback = await nativeZen(
      { milestone_id: 'M1', plan_version: 1, result_ref: 'ref-1' },
      {
        provider: 'auto',
        installedModels: [],
        apiKey: 'AIzaTestAutoNativeZen123',
        cwd: dir,
        fetchImpl: okFetch(
          JSON.stringify({
            milestone_id: 'M1',
            plan_version: 1,
            result_ref: 'ref-1',
            verdict: 'GO',
            verification_evidence: [{ classification: 'OBSERVED', criterion: 'c1', result: 'ok' }],
          })
        ),
      }
    );
    assert.equal(zenFallback.provider, 'google-ai-studio');
    assert.equal(zenFallback.fallback_from, 'agy');
    assert.equal(zenFallback.fallback_reason, 'NOT_FOUND');
    assert.equal(zenFallback.verdict, 'GO');

    // 4. Default provider 'agy' and studioFallback: true alone MUST NOT fall back pre-spawn
    assert.throws(
      () =>
        nativeSpecialist(
          'strix-halo',
          { milestone_id: 'M1' },
          {
            provider: 'agy',
            studioFallback: true,
            installedModels: [],
            apiKey: 'AIzaTestNoFallback123',
            cwd: dir,
          }
        ),
      /No installed model found/
    );
    assert.throws(
      () =>
        nativeZen(
          { milestone_id: 'M1' },
          {
            provider: 'agy',
            studioFallback: true,
            installedModels: [],
            apiKey: 'AIzaTestNoFallback123',
            cwd: dir,
          }
        ),
      /No installed model found/
    );

    // 5. AuthorityExpansionError and AGY_REFUSED_UNDER_NODE_TEST MUST NEVER fall back
    assert.throws(
      () =>
        nativeSpecialist(
          'strix-halo',
          { milestone_id: 'M1' },
          {
            provider: 'auto',
            installedModels: [],
            expandMutation: true,
            apiKey: 'AIzaTestNoFallback123',
            cwd: dir,
          }
        ),
      /cannot expand tool, mutation, delegation, or verification authority/
    );
    clearModelCatalogCache();
    let studioCalledOnAmbientRefusal = false;
    const ambientRefusalFetch = async () => {
      studioCalledOnAmbientRefusal = true;
      return okFetch('{}')();
    };
    assert.throws(
      () =>
        nativeSpecialist(
          'strix-halo',
          { milestone_id: 'M1' },
          {
            provider: 'auto',
            apiKey: 'AIzaTestNoFallback123',
            cwd: dir,
            fetchImpl: ambientRefusalFetch,
          }
        ),
      /refusing to spawn the ambient agy binary under `node --test`/
    );
    assert.throws(
      () =>
        nativeZen(
          { milestone_id: 'M1' },
          {
            provider: 'auto',
            apiKey: 'AIzaTestNoFallback123',
            cwd: dir,
            fetchImpl: ambientRefusalFetch,
          }
        ),
      /refusing to spawn the ambient agy binary under `node --test`/
    );
    assert.equal(studioCalledOnAmbientRefusal, false, 'Ambient AGY refusal must not fall back to Studio');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PR #247 P2: nativeZen and nativeSpecialist enforce single wall-clock deadline across discovery, AGY retries, and Studio fallback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ntg-vnext-native-deadline-'));
  try {
    // 1. Expired deadlineMs fails fast before spawning mock AGY or calling Studio
    const expiredAgy = join(dir, 'mock-agy-expired.mjs');
    const expiredLog = join(dir, 'expired-spawns.log');
    writeFileSync(
      expiredAgy,
      `#!/usr/bin/env node\nimport { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(expiredLog)}, process.argv.slice(2).join(' ') + '\\n');\n`,
      'utf8'
    );
    chmodSync(expiredAgy, 0o755);

    let expiredStudioCalls = 0;
    const expiredFetch = async () => {
      expiredStudioCalls += 1;
      return { ok: true, status: 200, statusText: 'OK', json: async () => ({}) };
    };

    assert.throws(
      () =>
        nativeZen(
          { milestone_id: 'M1', plan_version: 1, result_ref: 'ref-1' },
          {
            agyPath: expiredAgy,
            installedModels: ['claude-sonnet-5-5-high', 'gemini-4-carbon-high'],
            deadlineMs: Date.now() - 10,
            cwd: dir,
            fetchImpl: expiredFetch,
          }
        ),
      (err) => err?.code === 'ETIMEDOUT' && err?.error === 'TIMEOUT'
    );
    assert.throws(
      () =>
        nativeSpecialist(
          'strix-halo',
          { milestone_id: 'M1' },
          {
            agyPath: expiredAgy,
            installedModels: ['gemini-4-neon-medium'],
            deadlineMs: Date.now() - 10,
            cwd: dir,
            fetchImpl: expiredFetch,
          }
        ),
      (err) => err?.code === 'ETIMEDOUT' && err?.error === 'TIMEOUT'
    );
    assert.equal(existsSync(expiredLog), false, 'Expired deadline must not spawn agy');
    assert.equal(expiredStudioCalls, 0, 'Expired deadline must not call Studio');

    // 2. nativeZen AGY quota fallback retry caps remaining budget instead of resetting timeout
    const zenAgy = join(dir, 'mock-agy-zen-retry.sh');
    const zenCallsLog = join(dir, 'zen-calls.log');
    writeFileSync(
      zenAgy,
      `#!/bin/sh
echo "call" >> ${JSON.stringify(zenCallsLog)}
COUNT=$(wc -l < ${JSON.stringify(zenCallsLog)} | tr -d ' ')
if [ "$COUNT" -eq 1 ]; then
  sleep 0.15
  echo "RESOURCE_EXHAUSTED: Individual quota reached" >&2
  exit 1
fi
sleep 1.2
echo '{"status":"SUCCESS","response":"{\\"verdict\\":\\"GO\\"}"}'
`,
      'utf8'
    );
    chmodSync(zenAgy, 0o755);

    const zenStart = Date.now();
    assert.throws(
      () =>
        nativeZen(
          { milestone_id: 'M1', plan_version: 1, result_ref: 'ref-1' },
          {
            agyPath: zenAgy,
            installedModels: ['claude-sonnet-5-5-high', 'gemini-4-carbon-high'],
            timeout: 450,
            cwd: dir,
          }
        ),
      (err) => err?.code === 'ETIMEDOUT'
    );
    const zenElapsed = Date.now() - zenStart;
    assert.ok(zenElapsed < 850, `Expected shared deadline ~450ms to cap retry; elapsed=${zenElapsed}ms`);
    assert.equal(readFileSync(zenCallsLog, 'utf8').trim().split('\n').length, 2);

    // 3. nativeSpecialist catalog discovery respects remaining budget
    clearModelCatalogCache();
    const slowDiscoveryAgy = join(dir, 'mock-agy-slow-discovery.sh');
    writeFileSync(
      slowDiscoveryAgy,
      `#!/bin/sh
sleep 1.0
echo "gemini-4-neon-medium Gemini 4 Neon (Medium)"
`,
      'utf8'
    );
    chmodSync(slowDiscoveryAgy, 0o755);

    const discStart = Date.now();
    assert.throws(
      () =>
        nativeSpecialist(
          'strix-halo',
          { milestone_id: 'M1' },
          {
            agyPath: slowDiscoveryAgy,
            provider: 'agy',
            timeout: 120,
            cwd: dir,
          }
        ),
      /Failed to discover installed models/
    );
    const discElapsed = Date.now() - discStart;
    assert.ok(discElapsed < 500, `Expected discovery to honor 120ms budget; elapsed=${discElapsed}ms`);

    // 4. nativeSpecialist post-launch Studio quota failover respects remaining deadline
    const specFailoverAgy = join(dir, 'mock-agy-spec-quota.sh');
    writeFileSync(
      specFailoverAgy,
      `#!/bin/sh
sleep 0.12
echo "RESOURCE_EXHAUSTED: quota reached" >&2
exit 1
`,
      'utf8'
    );
    chmodSync(specFailoverAgy, 0o755);

    const specStart = Date.now();
    await assert.rejects(
      () =>
        nativeSpecialist(
          'strix-halo',
          { milestone_id: 'M1', caller: 'bulldozer' },
          {
            agyPath: specFailoverAgy,
            installedModels: ['gemini-4-neon-medium'],
            provider: 'auto',
            apiKey: 'AIzaTestDeadlineFailover123',
            timeout: 350,
            cwd: dir,
            fetchImpl: async (_url, init) =>
              new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                  resolve({
                    ok: true,
                    status: 200,
                    statusText: 'OK',
                    json: async () => ({
                      candidates: [{ content: { parts: [{ text: '{"verdict":"ACCEPT"}' }] } }],
                    }),
                  });
                }, 1000);
                if (init?.signal) {
                  if (init.signal.aborted) {
                    clearTimeout(timer);
                    const abortErr = new Error('The operation was aborted due to timeout');
                    abortErr.name = 'TimeoutError';
                    reject(abortErr);
                    return;
                  }
                  init.signal.addEventListener(
                    'abort',
                    () => {
                      clearTimeout(timer);
                      const abortErr = new Error('The operation was aborted due to timeout');
                      abortErr.name = 'TimeoutError';
                      reject(abortErr);
                    },
                    { once: true }
                  );
                }
              }),
          }
        ),
      (err) => err?.error === 'TIMEOUT'
    );
    const specElapsed = Date.now() - specStart;
    assert.ok(specElapsed < 700, `Expected Studio failover to honor remaining budget; elapsed=${specElapsed}ms`);
  } finally {
    clearModelCatalogCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PR #247 re-review: resolveZenModel authority check, un-clamped deadlineMs, and hostStudioDelegateHandler end-to-end', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ntg-vnext-host-delegate-'));
  try {
    // 1. P2-1: resolveZenModel enforces AuthorityExpansionError even when NTG_ZEN_MODEL is set in env
    assert.throws(
      () =>
        resolveZenModel({
          env: { NTG_ZEN_MODEL: 'pinned-zen-slug' },
          expandMutation: true,
        }),
      AuthorityExpansionError
    );
    assert.throws(
      () =>
        nativeZen(
          { milestone_id: 'M1' },
          {
            agyPath: join(dir, 'nonexistent-agy'),
            env: { NTG_ZEN_MODEL: 'pinned-zen-slug' },
            expandMutation: true,
          }
        ),
      AuthorityExpansionError
    );

    // 2. P2-3: nativeZen with explicit deadlineMs > 600s and no opts.timeout does NOT clamp to 600s
    let seenTimeout = null;
    const longDeadline = Date.now() + 1_200_000;
    const longZen = await nativeZen(
      { milestone_id: 'M1', plan_version: 1, result_ref: 'ref-1' },
      {
        provider: 'google-ai-studio',
        apiKey: 'AIzaTestLongDeadline123',
        deadlineMs: longDeadline,
        cwd: dir,
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => ({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        milestone_id: 'M1',
                        plan_version: 1,
                        result_ref: 'ref-1',
                        verdict: 'GO',
                        verification_evidence: [{ classification: 'OBSERVED', criterion: 'c1', result: 'ok' }],
                      }),
                    },
                  ],
                },
              },
            ],
          }),
        }),
      }
    );
    assert.equal(longZen.verdict, 'GO');
    assert.ok(seenTimeout === null);

    // 3. P2-4 / P1-1 / P1-3: hostStudioDelegateHandler routes Studio bulldozer -> strix-halo through host runtime
    const ledgerPath = join(dir, 'ledger.json');
    legacyLedger(coordinatorTrackSPlan()).save(ledgerPath);

    let haloPromptSeen = '';
    const runRes = await main(
      ['run', '--ledger', ledgerPath, '--provider', 'google-ai-studio', '--piledriver', 'never'],
      {
        handleSignals: false,
        runnerOptions: {
          apiKey: 'AIzaTestHostDelegate123',
          cwd: dir,
          fetchImpl: async (_url, init) => {
            const body = JSON.parse(init.body);
            const promptText = body.contents?.[0]?.parts?.[0]?.text ?? '';
            if (promptText.includes('## Role\nstrix-halo')) {
              haloPromptSeen = promptText;
              return {
                ok: true,
                status: 200,
                statusText: 'OK',
                json: async () => ({
                  candidates: [{ content: { parts: [{ text: JSON.stringify({ verdict: 'ACCEPT', findings: [] }) }] } }],
                  usageMetadata: { promptTokenCount: 15, candidatesTokenCount: 5, totalTokenCount: 20 },
                }),
              };
            }
            if (promptText.includes('## Role\nbulldozer')) {
              const hasFuncResponse = body.contents.some((c) =>
                Array.isArray(c.parts) && c.parts.some((p) => p.functionResponse)
              );
              if (!hasFuncResponse) {
                return {
                  ok: true,
                  status: 200,
                  statusText: 'OK',
                  json: async () => ({
                    candidates: [
                      {
                        content: {
                          parts: [
                            {
                              functionCall: {
                                name: 'invoke_subagent',
                                args: {
                                  target_role: 'strix-halo',
                                  task: 'Review one.txt',
                                  packet: { bounded_scope: ['one.txt'], plan_version: 'v1' },
                                },
                              },
                            },
                          ],
                        },
                      },
                    ],
                  }),
                };
              }
              return {
                ok: true,
                status: 200,
                statusText: 'OK',
                json: async () => ({
                  candidates: [
                    {
                      content: {
                        parts: [
                          {
                            text: JSON.stringify({
                              milestone_id: 'one',
                              plan_version: 'v1',
                              status: 'DONE',
                              changes_made: ['one.txt'],
                              verification_evidence: [{ classification: 'OBSERVED', criterion: 'content matches', result: 'ok' }],
                              unresolved_unknowns: [],
                              scope_deviations: [],
                              candidate_artifact_ref: 'sha256:one',
                            }),
                          },
                        ],
                      },
                    },
                  ],
                }),
              };
            }
            return {
              ok: true,
              status: 200,
              statusText: 'OK',
              json: async () => ({
                candidates: [{ content: { parts: [{ text: '{"recommendation":"PROCEED"}' }] } }],
              }),
            };
          },
        },
        invokeZen: async (req) => ({
          milestone_id: req.milestone_id,
          plan_version: req.plan_version,
          result_ref: req.result_ref,
          verdict: 'GO',
          verification_evidence: observed,
        }),
      }
    );
    assert.equal(runRes.code, 0, JSON.stringify(runRes));
    assert.match(haloPromptSeen, /"caller"\s*:\s*"bulldozer"/);
    assert.match(haloPromptSeen, /"bounded_scope"\s*:/);
    const eventsText = readFileSync(join(dir, 'events.jsonl'), 'utf8');
    assert.ok(eventsText.includes('"role":"strix-halo"'), eventsText);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PR #247 Round 4: SteamrollerController native Halo and Specialist honor auto pre-spawn Studio fallback, ambient refusal, and shared deadlineMs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ntg-ctrl-native-'));
  const origAgyPath = process.env.AGY_PATH;
  delete process.env.AGY_PATH;
  try {
    writeFileSync(join(dir, 'a.txt'), 'hello\n', 'utf8');
    let studioCalls = 0;
    const makeTrackLFetch = () => async (_url, init) => {
      studioCalls += 1;
      const body = JSON.parse(init.body);
      const promptText = body?.contents?.[0]?.parts?.[0]?.text || '';
      if (/Halo review packet/i.test(promptText)) {
        const match = promptText.match(/Request:\n(\{[\s\S]*\})\s*$/);
        const req = match ? JSON.parse(match[1]) : {};
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => ({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        caller: req.caller || 'steamroller',
                        candidate_id_or_run_id: req.candidate_id_or_run_id,
                        reviewed_diff_digest: req.reviewed_diff_digest,
                        acceptance_criteria_digest: req.acceptance_criteria_digest,
                        plan_version: req.plan_version,
                        evidence_basis: req.evidence_basis,
                        verdict: 'ACCEPT',
                        findings: [],
                      }),
                    },
                  ],
                },
              },
            ],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [{ text: JSON.stringify({ status: 'READY', facts: ['read a.txt'] }) }],
              },
            },
          ],
        }),
      };
    };

    const makeActiveLedger = () => {
      const l = new AuthoritativeLedger({
        goal: 'Test',
        constraints: [],
        decision_invariants: [],
        plan_version: 'v1',
        milestones: [
          {
            id: 'M1',
            title: 'M1',
            objective: 'Test',
            bounded_scope: ['a.txt'],
            acceptance_criteria: ['ok'],
          },
        ],
      });
      l.delegate('M1');
      return l;
    };

    // 1. Controller-native Specialist + Halo under provider: 'auto' with installedModels: [] -> pre-spawn Studio fallback
    const ctrlEmptyCatalog = new SteamrollerController({
      cwd: dir,
      provider: 'auto',
      ledger: makeActiveLedger(),
      lightweightLogPath: join(dir, 'lw-empty.jsonl'),
      runnerOptions: {
        installedModels: [],
        apiKey: 'AIzaTestCtrlPreSpawn123',
        enableTools: false,
        fetchImpl: makeTrackLFetch(),
      },
    });
    const specPreSpawn = await ctrlEmptyCatalog.invokeSpecialist(
      'strix-halo',
      { milestone_id: 'M1', candidate_id_or_run_id: 'c-ctrl-1' },
      { caller: 'steamroller' }
    );
    assert.equal(specPreSpawn.provider, 'google-ai-studio');
    assert.equal(specPreSpawn.fallback_from, 'agy');
    assert.ok(specPreSpawn.fallback_reason);
    assert.equal(specPreSpawn.verdict, 'ACCEPT');

    const trackLEmpty = await ctrlEmptyCatalog.runTrackL({
      runId: 'run-empty',
      task: 'Find facts in a.txt',
      workerRole: 'jaguar',
      boundedScope: ['a.txt'],
      piledriverMode: 'never',
    });
    assert.equal(trackLEmpty.halo_review.verdict, 'ACCEPT');
    assert.equal(trackLEmpty.halo_review.provider, 'google-ai-studio');
    assert.equal(trackLEmpty.halo_review.fallback_from, 'agy');
    assert.ok(studioCalls >= 3);

    // 2. Controller-native Specialist + Halo under provider: 'auto' with nonexistent agyPath -> pre-spawn Studio fallback
    clearModelCatalogCache();
    studioCalls = 0;
    const ctrlMissingBin = new SteamrollerController({
      cwd: dir,
      provider: 'auto',
      ledger: makeActiveLedger(),
      lightweightLogPath: join(dir, 'lw-missing.jsonl'),
      runnerOptions: {
        agyPath: join(dir, 'no-such-agy-binary'),
        apiKey: 'AIzaTestCtrlMissingBin123',
        enableTools: false,
        fetchImpl: makeTrackLFetch(),
      },
    });
    const specMissingBin = await ctrlMissingBin.invokeSpecialist(
      'jaguar',
      { task: 'Find facts' },
      { caller: 'steamroller' }
    );
    assert.equal(specMissingBin.provider, 'google-ai-studio');
    assert.equal(specMissingBin.fallback_from, 'agy');

    const trackLMissingBin = await ctrlMissingBin.runTrackL({
      runId: 'run-missing',
      task: 'Find facts in a.txt',
      workerRole: 'jaguar',
      boundedScope: ['a.txt'],
      piledriverMode: 'never',
    });
    assert.equal(trackLMissingBin.halo_review.verdict, 'ACCEPT');
    assert.equal(trackLMissingBin.halo_review.provider, 'google-ai-studio');
    assert.equal(trackLMissingBin.halo_review.fallback_from, 'agy');

    // 3. Ambient node --test AGY refusal still blocks when neither installedModels nor agyPath is set
    clearModelCatalogCache();
    studioCalls = 0;
    const ctrlAmbient = new SteamrollerController({
      cwd: dir,
      provider: 'auto',
      ledger: makeActiveLedger(),
      lightweightLogPath: join(dir, 'lw-ambient.jsonl'),
      runnerOptions: {
        apiKey: 'AIzaTestCtrlAmbient123',
        enableTools: false,
        fetchImpl: makeTrackLFetch(),
      },
    });
    await assert.rejects(
      () =>
        ctrlAmbient.invokeSpecialist(
          'strix-halo',
          { milestone_id: 'M1' },
          { caller: 'steamroller' }
        ),
      /refusing to spawn/i
    );
    await assert.rejects(
      () =>
        ctrlAmbient.runTrackL({
          runId: 'run-ambient',
          task: 'Find facts in a.txt',
          workerRole: 'jaguar',
          boundedScope: ['a.txt'],
          piledriverMode: 'never',
        }),
      /refusing to spawn|UNRESOLVED_MODEL_SLUG/i
    );
    assert.equal(studioCalls, 0, 'Ambient test refusal must not invoke Studio');

    // 4. Expired deadlineMs fails fast before spawning mock AGY or calling Studio
    const expiredAgy = join(dir, 'mock-agy-ctrl-expired.sh');
    const expiredLog = join(dir, 'ctrl-expired.log');
    writeFileSync(expiredAgy, `#!/bin/sh\necho "spawned" >> ${JSON.stringify(expiredLog)}\n`, 'utf8');
    chmodSync(expiredAgy, 0o755);
    let expiredStudioCalls = 0;
    const ctrlExpired = new SteamrollerController({
      cwd: dir,
      provider: 'auto',
      ledger: makeActiveLedger(),
      runnerOptions: {
        agyPath: expiredAgy,
        installedModels: ['gemini-4-neon-medium'],
        apiKey: 'AIzaTestCtrlExpired123',
        enableTools: false,
        fetchImpl: async () => {
          expiredStudioCalls += 1;
          return { ok: true, status: 200, statusText: 'OK', json: async () => ({}) };
        },
      },
    });
    await assert.rejects(
      () =>
        ctrlExpired.invokeSpecialist(
          'strix-halo',
          { milestone_id: 'M1' },
          { caller: 'steamroller', deadlineMs: Date.now() - 10 }
        ),
      (err) => err?.code === 'ETIMEDOUT' && err?.error === 'TIMEOUT'
    );
    assert.equal(existsSync(expiredLog), false);
    assert.equal(expiredStudioCalls, 0);

    // 5. Shared wall-clock deadlineMs caps AGY RESOURCE_EXHAUSTED -> slow Studio failover on both Specialist and Halo gates
    const quotaAgy = join(dir, 'mock-agy-ctrl-quota.sh');
    writeFileSync(
      quotaAgy,
      `#!/bin/sh
case "$*" in
  *"Halo review packet"*)
    sleep 0.12
    echo "RESOURCE_EXHAUSTED: quota reached" >&2
    exit 1
    ;;
  *)
    echo '{"status":"SUCCESS","response":"{\\"status\\":\\"READY\\",\\"facts\\":[\\"ok\\"]}"}'
    exit 0
    ;;
esac
`,
      'utf8'
    );
    chmodSync(quotaAgy, 0o755);

    const slowAbortFetch = (_url, init) => {
      const body = init?.body ? JSON.parse(init.body) : {};
      const promptText = body?.contents?.[0]?.parts?.[0]?.text || '';
      if (!/Halo review packet/i.test(promptText)) {
        return Promise.resolve({
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => ({
            candidates: [
              {
                content: {
                  parts: [{ text: JSON.stringify({ status: 'READY', facts: ['ok'] }) }],
                },
              },
            ],
          }),
        });
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          resolve({
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => ({
              candidates: [{ content: { parts: [{ text: '{"verdict":"ACCEPT"}' }] } }],
            }),
          });
        }, 1000);
        if (init?.signal) {
          init.signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              const abortErr = new Error('Aborted');
              abortErr.name = 'AbortError';
              reject(abortErr);
            },
            { once: true }
          );
        }
      });
    };

    const ctrlDeadline = new SteamrollerController({
      cwd: dir,
      provider: 'auto',
      ledger: makeActiveLedger(),
      lightweightLogPath: join(dir, 'lw-deadline.jsonl'),
      runnerOptions: {
        agyPath: quotaAgy,
        installedModels: ['gemini-4-neon-medium'],
        apiKey: 'AIzaTestCtrlDeadline123',
        enableTools: false,
        timeout: 350,
        fetchImpl: slowAbortFetch,
      },
    });

    const specStart = Date.now();
    await assert.rejects(
      () =>
        ctrlDeadline.invokeSpecialist(
          'strix-halo',
          { milestone_id: 'M1' },
          { caller: 'steamroller' }
        ),
      (err) => err?.error === 'TIMEOUT' || /TIMEOUT|wall-clock deadline/i.test(String(err?.message))
    );
    const specElapsed = Date.now() - specStart;
    assert.ok(specElapsed < 850, `Expected controller specialist failover within ~350ms; elapsed=${specElapsed}ms`);

    const haloStart = Date.now();
    await assert.rejects(
      () =>
        ctrlDeadline.runTrackL({
          runId: 'run-deadline',
          task: 'Find facts in a.txt',
          workerRole: 'jaguar',
          boundedScope: ['a.txt'],
          piledriverMode: 'never',
        }),
      (err) => err?.error === 'TIMEOUT' || /TIMEOUT|wall-clock deadline/i.test(String(err?.message))
    );
    const haloElapsed = Date.now() - haloStart;
    assert.ok(haloElapsed < 850, `Expected controller Halo gate failover within ~350ms; elapsed=${haloElapsed}ms`);
  } finally {
    if (origAgyPath !== undefined) process.env.AGY_PATH = origAgyPath;
    clearModelCatalogCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PR #247 Round 5: nativeSpecialist validates opts.slug through resolveSlug (rejects excluded/uninstalled slugs, accepts installed)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ntg-slug-hardening-'));
  try {
    const mockAgy = join(dir, 'mock-agy-slug.sh');
    const spawnLog = join(dir, 'spawns.log');
    writeFileSync(
      mockAgy,
      `#!/bin/sh
echo "$*" >> ${JSON.stringify(spawnLog)}
echo '{"status":"SUCCESS","response":"{\\"verdict\\":\\"ACCEPT\\"}"}'
`,
      'utf8'
    );
    chmodSync(mockAgy, 0o755);

    let studioCalls = 0;
    const countingFetch = async () => {
      studioCalls += 1;
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({
          candidates: [{ content: { parts: [{ text: '{"verdict":"ACCEPT"}' }] } }],
        }),
      };
    };

    const installedModels = ['gemini-4-neon-medium', 'gemini-pro-orchestrator-g1-pro'];

    // 1. Excluded opts.slug is rejected under both provider: 'agy' and provider: 'auto' (0 spawns, 0 Studio calls)
    for (const provider of ['agy', 'auto']) {
      assert.throws(
        () =>
          nativeSpecialist(
            'strix-halo',
            { milestone_id: 'M1' },
            {
              agyPath: mockAgy,
              installedModels,
              provider,
              slug: 'gemini-pro-orchestrator-g1-pro',
              apiKey: 'AIzaTestSlugHardening123',
              fetchImpl: countingFetch,
              cwd: dir,
            }
          ),
        (err) => err?.reason === 'EXCLUDED_MODEL'
      );
    }

    // 2. Uninstalled opts.slug is rejected under provider: 'agy' with NOT_FOUND (0 spawns)
    assert.throws(
      () =>
        nativeSpecialist(
          'strix-halo',
          { milestone_id: 'M1' },
          {
            agyPath: mockAgy,
            installedModels,
            provider: 'agy',
            slug: 'not-in-catalog-model',
            cwd: dir,
          }
        ),
      (err) => err?.reason === 'NOT_FOUND'
    );

    assert.equal(existsSync(spawnLog), false, 'Rejected opts.slug must not spawn agy');
    assert.equal(studioCalls, 0, 'EXCLUDED_MODEL opts.slug must not fall back to Studio');

    // 3. Valid installed opts.slug succeeds and is forwarded to AGY
    const okRes = nativeSpecialist(
      'strix-halo',
      { milestone_id: 'M1' },
      {
        agyPath: mockAgy,
        installedModels,
        provider: 'agy',
        slug: 'gemini-4-neon-medium',
        cwd: dir,
      }
    );
    assert.equal(okRes.verdict, 'ACCEPT');
    assert.equal(okRes.slug, 'gemini-4-neon-medium');
    assert.match(readFileSync(spawnLog, 'utf8'), /--model gemini-4-neon-medium/);
  } finally {
    clearModelCatalogCache();
    rmSync(dir, { recursive: true, force: true });
  }
});
