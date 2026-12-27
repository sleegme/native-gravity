import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { nativeSpecialist } from '../scripts/ntg-vnext.mjs';
import { invoke, invokeTransport, isStrictlyReadOnlyRole } from '../scripts/runner.mjs';
import { invokeStudio } from '../scripts/studio-runner.mjs';
import { SteamrollerController, TrackRunner } from '../scripts/spine.mjs';
import { getRoleAuthority, ModelRouter, resolveSlug, resolveStudioRoute } from '../src/core/model-router.mjs';
import { executeStudioToolCall, getAllowedStudioTools } from '../src/core/studio-tool-adapter.mjs';
import { legacyLedger } from './fixtures/legacy-ledger.mjs';

const installedModels = ['Low', 'Medium'].map(effort => ({
  slug: `gemini-4-hydrogen-${effort.toLowerCase()}`, description: `Gemini 4 Hydrogen (${effort})`,
}));
const levels = ['full', 'no_shell', 'read_only'];
function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'ntg-access-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const agyPath = join(cwd, 'fake-agy.mjs');
  const log = join(cwd, 'launch.json');
  writeFileSync(agyPath, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
writeFileSync(${JSON.stringify(log)}, JSON.stringify({
  access: process.env.NTG_BOBCAT_ACCESS, role: process.env.NTG_ACTIVE_ROLE,
  slug: args[args.indexOf('--model') + 1]
}));
if (process.env.FAKE_QUOTA === '1') { console.error('RESOURCE_EXHAUSTED: quota exhausted'); process.exit(1); }
console.log(JSON.stringify({status:'SUCCESS', response: JSON.stringify({status:'READY', facts:['fact']})}));
`, { mode: 0o755 });
  return { opts: { cwd, agyPath, installedModels, provider: 'agy' }, log,
    launch: () => JSON.parse(readFileSync(log, 'utf8')) };
}
const response = parts => new Response(JSON.stringify({ candidates: [{ content: { parts } }] }));

for (const bobcatAccess of [...levels, 'read_only_no_shell']) {
  test(`Studio default for ${bobcatAccess} Bobcat`, t => {
    const { opts: { cwd } } = fixture(t);
    const route = resolveStudioRoute('bobcat', { cwd, bobcatAccess, env: {} });
    assert.equal(route.source, 'default');
    assert.equal(route.model, bobcatAccess === 'full' ? 'gemini-2.5-flash' : 'gemini-2.5-flash-lite');
  });
}

for (const access of levels) {
  test(`native ${access} overwrites inherited access, sets actual model and keeps role`, async t => {
    const h = fixture(t);
    const opts = { ...h.opts, env: { NTG_BOBCAT_ACCESS: access === 'full' ? 'read_only' : 'full' },
      ...(access === 'full' ? {} : { bobcatAccess: access }) };
    const expected = { access, role: 'bobcat', slug: installedModels[access === 'full' ? 1 : 0].slug };
    await nativeSpecialist('bobcat', { task: 'inspect' }, opts);
    assert.deepEqual(h.launch(), expected);
    assert.equal(invokeTransport({ ...opts, role: 'bobcat', slug: expected.slug, prompt: 'inspect' }).ok, true);
    assert.deepEqual(h.launch(), expected);
    const authority = getRoleAuthority('bobcat', opts);
    assert.equal(authority.canMutateProjectFiles, access !== 'read_only');
    assert.equal(authority.canRunCommand, access !== 'no_shell');
    assert.deepEqual(authority.allowedDelegations, []);
    assert.equal(isStrictlyReadOnlyRole('bobcat', opts), access === 'read_only');
  });

  test(`Studio ${access} restricts declarations and actual tool execution`, async t => {
    const { opts: { cwd } } = fixture(t);
    const opts = { cwd, bobcatAccess: access, env: { NTG_BOBCAT_ACCESS: access === 'full' ? 'read_only' : 'full' } };
    const tools = ['read_file', 'list_dir'];
    if (access !== 'read_only') tools.push('write_file', 'edit_file');
    if (access !== 'no_shell') tools.push('run_command');
    assert.deepEqual([...getAllowedStudioTools('bobcat', opts)], tools);
    assert.equal(resolveStudioRoute('bobcat', opts).model,
      access === 'full' ? 'gemini-2.5-flash' : 'gemini-2.5-flash-lite');
    const requests = [];
    const result = await invokeStudio('bobcat', { task: 'local fake' }, {
      ...opts, apiKey: 'local-fake', model: 'mock', enableTools: true,
      fetchImpl: async (_url, init) => {
        requests.push(JSON.parse(init.body));
        return requests.length === 1
          ? response([{ functionCall: { name: 'write_file', args: { path: 'out.txt', content: 'ok' } } }])
          : response([{ text: 'done' }]);
      },
    });
    assert.deepEqual(requests[0].tools[0].functionDeclarations.map(fn => fn.name), tools);
    assert.equal(existsSync(join(cwd, 'out.txt')), access !== 'read_only');
    assert.equal(result.ok, true);
    const shell = await executeStudioToolCall('bobcat',
      { name: 'run_command', args: { command: 'node --version' } }, opts);
    assert.equal(shell.ok, access === 'full');
    const delegate = await executeStudioToolCall('bobcat',
      { name: 'invoke_subagent', args: { target_role: 'strix-halo', task: 'review' } }, opts);
    assert.equal(delegate.denied, true);
  });
}

test('unknown access is rejected before native launch, model selection and Studio fetch', async t => {
  const h = fixture(t);
  const opts = { ...h.opts, bobcatAccess: 'admin', apiKey: 'fake', model: 'mock',
    fetchImpl: () => assert.fail('no fetch') };
  const error = { error: 'AUTHORITY_EXPANSION_DENIED' };
  assert.throws(() => resolveSlug('bobcat', opts), error);
  assert.throws(() => nativeSpecialist('bobcat', {}, opts), error);
  assert.throws(() => invoke('bobcat', {}, opts), error);
  await assert.rejects(invokeStudio('bobcat', {}, opts), error);
  assert.equal(existsSync(h.log), false);
});

test('only read-only Bobcat may fail over to Studio, with the same restricted tool list', async t => {
  const h = fixture(t);
  const requests = [];
  for (const access of levels) {
    const call = async () => nativeSpecialist('bobcat', { task: 'check' }, {
      ...h.opts, bobcatAccess: access, env: { FAKE_QUOTA: '1' }, apiKey: 'fake', studioFallback: true,
      fetchImpl: async (_url, init) => {
        requests.push(JSON.parse(init.body));
        return response([{ text: JSON.stringify({ status: 'READY', facts: ['ok'] }) }]);
      },
    });
    if (access === 'read_only') await call();
    else await assert.rejects(call());
  }
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].tools[0].functionDeclarations.map(fn => fn.name), ['read_file', 'list_dir', 'run_command']);
});

for (const [role, access] of [['jaguar', 'read_only'], ['puma', 'no_shell']]) {
  for (const legacy of [false, true]) {
    test(`${legacy ? 'legacy' : 'new'} worker_role ${role} dispatches with original authority`, async t => {
      const { opts: { cwd } } = fixture(t);
      const ledgerPath = join(cwd, 'ledger.json');
      const plan = { goal: 'small task', track: 'S', milestones: [{
        id: 'm', objective: role === 'jaguar' ? 'Locate all saveLedger callers' : 'Fix typo in README.md',
        bounded_scope: ['README.md'], worker_role: role, acceptance_criteria: ['checked'],
      }] };
      writeFileSync(join(cwd, 'README.md'), 'initial');
      if (legacy) legacyLedger(plan).save(ledgerPath);
      const calls = [];
      const controller = new SteamrollerController({
        cwd, ledgerPath, acquireLock: true, handleSignals: false,
        ...(legacy ? {} : { plan }), requireInitialPlanning: false,
        modelRouter: new ModelRouter({ installedModels }),
        invokeSpecialist: (worker, packet, options) => {
          calls.push([worker, options.bobcatAccess]);
          assert.equal(packet.harness.layer2.authority.canRunCommand, !legacy && access === 'read_only');
          assert.equal(packet.harness.layer2.authority.readOnly, access === 'read_only');
          if (access === 'read_only') return { status: 'READY', facts: ['observed'] };
          writeFileSync(join(cwd, 'README.md'), 'edited');
          return { status: 'READY', changes_made: ['README.md'], verification_evidence: ['verified'] };
        },
        invokeZen: req => ({
          milestone_id: 'm', plan_version: req.plan_version, result_ref: req.result_ref, verdict: 'GO',
          verification_evidence: [{ classification: 'OBSERVED', criterion: 'checked', result: 'verified' }],
        }),
      });
      t.after(() => controller.close());
      assert.equal((await controller.runMilestone('m')).verified, true);
      assert.deepEqual(calls, [legacy ? [role, undefined] : ['bobcat', access]]);
    });
  }
}

test('Track L reroute request cannot grant a second worker more access', async t => {
  const { opts: { cwd } } = fixture(t);
  const calls = [];
  const runner = new TrackRunner({
    cwd, invokeWorker: (role, _packet, opts) => {
      calls.push([role, opts.bobcatAccess]);
      return { status: 'REROUTE_REQUIRED', reroute_to: 'bobcat', bobcatAccess: 'full' };
    },
  });
  const result = await runner.runTrackL({
    runId: 'limited', task: 'Locate all saveLedger callers', workerRole: 'jaguar', piledriverMode: 'never',
  });
  assert.equal(result.status, 'REROUTE_REQUIRED');
  assert.equal(result.verified, false);
  assert.ok(!result.record.assurance_badge);
  assert.deepEqual(calls, [['bobcat', 'read_only']]);
});

test('size, retry and explicit preference cannot widen a discovery assignment', () => {
  const controller = new SteamrollerController({ modelRouter: new ModelRouter({ installedModels }) });
  for (const preferredRole of ['puma', 'bobcat', undefined]) {
    const route = controller.selectWorkerRoute({
      track: 'M', task: 'Locate all callers', targetFiles: ['a.js', 'b.js', 'c.js'],
      preferredRole, recoveryMode: true, highRisk: true,
    });
    assert.equal(route.role, 'bobcat');
    assert.equal(route.bobcatAccess, preferredRole === 'puma' ? 'read_only_no_shell' : 'read_only');
    assert.equal(route.authority.canRunCommand, preferredRole !== 'puma');
    assert.equal(route.authority.canMutateProjectFiles, false);
    assert.equal(route.slug, 'gemini-4-hydrogen-low');
  }
});
