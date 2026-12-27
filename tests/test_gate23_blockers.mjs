import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { runCli } from '../scripts/ntg-vnext.mjs';
import { generateResultRef, LedgerKernel } from '../src/core/ledger-kernel.mjs';

const primary = 'Cedar.Pond+85/petal~42';
const fallback = 'tile !()+dawn/92~';
const explicit = 'amber+stone/94~';
const mixed = 'tile+%21%28%29%2bdawn%2F92%7e';
const uri = 'amber%2bstone%2F94~';
const criterion = 'dial is violet';
const observation = result => ({ classification: 'OBSERVED', criterion, result });
const report = { changes_made: ['gear.md'], verification_evidence: [observation('checked violet')] };
const plan = { goal: 'Set dial', track: 'S', plan_version: 'v1', milestones: [{
  id: 'gear', objective: 'Set violet dial', worker_role: 'bobcat', bounded_scope: ['gear.md'],
  acceptance_criteria: [criterion], dependencies: [], verify: ['node probe.cjs'],
}] };

async function project(t, probe, official = false) {
  const home = mkdtempSync(join(tmpdir(), 'ntg-observation-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cwd = join(home, 'desk');
  const dir = join(cwd, '.ntg');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'data');
  const put = (name, value) => writeFileSync(join(cwd, name), value);
  put('probe.cjs', probe);
  put('plan.json', JSON.stringify(plan));
  const base = { PATH: process.env.PATH, HOME: home, NTG_PROVIDER: 'agy', NTG_NO_REPORT_PROMPT: '1' };
  const env = { ...base, GOOGLE_AI_STUDIO_API_KEY: primary, GOOGLE_API_KEY: fallback };
  if (official) {
    const transcriptPath = join(home, '.gemini/antigravity-cli/brain/root/.system_generated/logs/transcript_full.jsonl');
    mkdirSync(dirname(transcriptPath), { recursive: true });
    writeFileSync(transcriptPath, '{}\n');
    const hook = fileURLToPath(new URL('../hooks/shell-safety-guard.py', import.meta.url));
    const root = spawnSync('python3', [hook], { env, timeout: 15000, input: JSON.stringify({
      cwd, conversationId: 'root', rootConversationId: 'root', transcriptPath,
      toolCall: { name: 'run_command', args: { CommandLine: 'pwd' } },
    }) });
    assert.equal(root.status, 0, root.stderr.toString());
  } else env.NTG_SUBAGENTS = '';
  const installedModels = ['Gemini 4 Hydrogen Low', 'Gemini 4 Hydrogen Medium', 'Gemini 4 Neon Medium',
    'Gemini 4 Carbon High', 'Claude Sonnet 5.5 High'].map(description =>
    ({ description, slug: description.toLowerCase().replace(/[ .]/g, '-') }));
  const requests = [];
  const deps = {
    handleSignals: false, env, runnerOptions: { env, apiKey: explicit, cwd, coverageCwd: cwd, installedModels },
    invokeSpecialist(role, request) {
      requests.push({ role, request });
      assert.equal(role, 'bobcat');
      put('gear.md', 'violet');
      return { ...report, status: 'READY', unresolved_unknowns: [], scope_deviations: [] };
    },
    invokeZen(request) {
      requests.push({ role: 'zen', request });
      return { milestone_id: 'gear', plan_version: 'v1', result_ref: request.result_ref, verdict: 'GO',
        verification_evidence: [observation('inspected the violet paint')] };
    },
  };
  let output = '';
  const stream = { write(text) { output += text; } };
  const run = (command, ...args) => runCli([command, '--ledger', path, ...args], {
    env: command === 'status' ? base : env, stdout: stream, stderr: stream, stdin: { isTTY: false },
    deps: command === 'status' ? { env: base, handleSignals: false, runnerOptions: { cwd, coverageCwd: cwd } } : deps,
  });
  assert.equal((await run('init', '--plan', join(cwd, 'plan.json'))).code, 0);
  const submit = async packet => {
    assert.equal((await run('begin', '--milestone', 'gear', ...official ? ['--escalate'] : [])).code, 0);
    put('gear.md', 'violet');
    put('.ntg/packet', JSON.stringify(packet));
    return run('submit', '--packet', join(dir, 'packet'));
  };
  const load = () => LedgerKernel.load(path);
  async function check(result) {
    const status = await run('status');
    assert.equal(status.code, 0);
    const saved = readdirSync(dir, { withFileTypes: true }).filter(f => f.isFile() && f.name !== 'packet')
      .map(f => readFileSync(join(dir, f.name), 'utf8'));
    const text = inspect([requests, result, status, load(), saved, output],
      { depth: null, maxStringLength: null, maxArrayLength: null });
    for (const marker of [primary, fallback, explicit, mixed, uri, 'petal~42']) {
      assert.equal(text.includes(marker), false, `exposed ${marker}`);
    }
  }
  return { run, submit, requests, load, check, deps };
}

for (const [source, result, diagnostic] of [
  ['author', `polished ${primary} ${mixed} ${uri}`, 'opal'],
  ['host', 'polished', `${primary} ${mixed} ${uri}`],
  ['clean', 'polished', 'opal'],
]) {
  test(`R22 official ticket and durable evidence retain safe ${source} feedback`, async t => {
    const h = await project(t, `console.error("meter ${diagnostic}")`, true);
    const reply = await h.submit({ ...report, verification_evidence: [observation(result)],
      unresolved_unknowns: source === 'author' ? [{ [uri]: mixed, note: 'chamfer' }] : [] });
    assert.equal(reply.out?.status, 'HALO_REVIEW_NEEDED', reply.error?.message);
    const candidate = h.load().evidence.gear.active_candidate;
    assert.equal(generateResultRef(candidate.payload), reply.out.result_ref);
    assert.match(reply.out.invoke_subagent.Prompt, /polished/);
    assert.match(reply.out.invoke_subagent.Prompt, source === 'host' ? /meter / : /meter opal/);
    assert.deepEqual(h.requests, []);
    await h.check(reply);
  });
}

for (const direct of [true, false]) {
  test(`R22-2 ${direct ? 'direct' : 'unattended'} success masks stdout before the 500 character tail`, async t => {
    const h = await project(t, `process.stdout.write("${primary}"+".".repeat(480));console.error("checked")`);
    const result = direct ? await h.submit(report) : await h.run('run', '--all', '--piledriver', 'never');
    assert.equal(result.code, 0, result.error?.message);
    assert.deepEqual(h.load().completed_milestones, ['gear']);
    const zen = h.requests.at(-1).request;
    assert.match(zen.verify_results[0].tail, /checked/);
    assert.equal(zen.candidate.verification_evidence.at(-1).tail, zen.verify_results[0].tail);
    await h.check(result);
  });

  test(`R22-2 ${direct ? 'direct exception' : 'correction and blockers'} preserve failure without stderr fragments`, async t => {
    const h = await project(t, `console.error("${primary}"+".".repeat(69)+" calibration ${mixed}");process.exitCode=3`);
    const result = direct ? await h.submit(report) : await h.run('run', '--all', '--piledriver', 'never');
    assert.equal(result.code, direct ? 1 : 2);
    const ledger = h.load();
    assert.deepEqual(ledger.completed_milestones, []);
    assert.deepEqual(h.requests.map(r => r.role), direct ? [] : ['bobcat', 'bobcat', 'bobcat']);
    assert.match(direct ? result.error.message : ledger.blockers[0].description, /exit 3.*calibration/);
    if (direct) assert.equal(ledger.directSession().status, 'BEGUN');
    else assert.equal(ledger.evidence.gear.failure_evidence.at(-1).status, 'BLOCKED');
    await h.check(result);
  });
}

test('R22-2 report-only salvage receives protected verification results before a candidate exists', async t => {
  const h = await project(t, `console.log("calibration ${uri}")`);
  const worker = h.deps.invokeSpecialist;
  h.deps.invokeSpecialist = (role, packet) => {
    const answer = worker(role, packet);
    if (!packet.salvage) throw Object.assign(new Error('interrupted'), { code: 'ETIMEDOUT' });
    return answer;
  };
  const result = await h.run('run', '--all', '--piledriver', 'never');
  assert.equal(result.code, 0, result.error?.message);
  assert.match(h.requests[1].request.salvage.verify_results[0].tail, /calibration/);
  assert.deepEqual(h.load().completed_milestones, ['gear']);
  await h.check(result);
});

test('R22-1 confidential criterion is not rewritten into a different observation', async t => {
  const h = await project(t, 'console.log("checked")');
  const reply = await h.submit({ ...report, verification_evidence: [{ ...observation('checked'), criterion: uri }] });
  assert.equal(reply.code, 1);
  assert.deepEqual(h.requests, []);
  assert.equal(h.load().directSession().status, 'BEGUN');
  await h.check(reply);
});

test('kernel refuses confidential candidate bytes before assigning a reference or storing a payload', () => {
  const ledger = new LedgerKernel(plan);
  ledger.delegate('gear');
  const packet = { ...report, milestone_id: 'gear', plan_version: 'v1', status: 'DONE',
    verification_evidence: [observation(uri)], scope_deviations: [], unresolved_unknowns: [] };
  assert.throws(() => ledger.receiveCandidate(packet, { apiKey: explicit }), { code: 'INVALID_TRANSITION' });
  assert.equal(ledger.evidence.gear?.active_candidate, undefined);
  const clean = { ...packet, ...report };
  assert.equal(ledger.receiveCandidate(clean, { apiKey: explicit }).result_ref, generateResultRef(clean));
});
