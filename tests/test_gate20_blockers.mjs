import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { nativeSpecialist, nativeZen } from '../scripts/ntg-vnext.mjs';
import { LightweightLog, bindHaloAnswer, requireHaloReceipt } from '../src/core/lightweight-log.mjs';
import { TrackRunner } from '../src/runtime/track-runner.mjs';

const primary = 'cloud.Step+93/sea~19';
const fallback = "bamboo !()+ice/46'";
const mixed = encodeURIComponent(primary).replace('%2F', '%2f');
const query = value => new URLSearchParams({ key: value }).toString().slice(4);
const env = { GOOGLE_AI_STUDIO_API_KEY: primary, GOOGLE_API_KEY: fallback };
const markers = [primary, mixed, query(primary), fallback, encodeURIComponent(fallback), query(fallback)];
const blockers = [{ [`missing ${query(primary)}`]: 'cannot open file',
  [`missing ${query(fallback)}`]: 'cannot read dial' }, `endpoint ${markers.join(' ')}`];
const request = { caller: 'steamroller', candidate_id_or_run_id: 'gear', reviewed_diff_digest: 'diff',
  acceptance_criteria_digest: 'criteria', plan_version: 'v1', evidence_basis: ['checked file'] };

function confidential(value) {
  const text = JSON.stringify(value);
  for (const marker of markers) assert.equal(text.includes(marker), false, `exposed ${marker}`);
}

test('R19-1 supplied failure masks query names and values in ordinary uncaught stderr', () => {
  const module = new URL('../src/core/lightweight-log.mjs', import.meta.url);
  const probe = `import {requireHaloReceipt} from '${module}';
    requireHaloReceipt({status:'BLOCKED', blockers:JSON.parse(process.argv[1])});`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', probe, JSON.stringify(blockers)],
    { env, timeout: 15000, encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'] });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /LightweightLogError.*BLOCKED/);
  assert.match(result.stderr, /cannot read dial/);
  confidential(result.stderr);
});

function fixture(t, provider) {
  const cwd = mkdtempSync(join(tmpdir(), 'ntg-review-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const agyPath = join(cwd, 'agy.mjs');
  writeFileSync(agyPath, `#!/usr/bin/env node
console.log(JSON.stringify({ status: 'SUCCESS', response: process.env.ANSWER }));`, { mode: 0o755 });
  const installedModels = [{ description: 'Gemini 4 Neon Medium', slug: 'gemini-4-neon-medium' }];
  const options = answer => {
    const text = JSON.stringify(answer);
    return { cwd, provider, agyPath, installedModels, enableTools: false, env: { ...env, HOME: cwd, ANSWER: text },
      fetchImpl: async () => ({ ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text }] } }] }) }) };
  };
  const review = (q, fields) => nativeSpecialist('strix-halo', q,
    options({ ...q, evidence_basis: ['observed [redacted]'], verdict: 'ACCEPT', ...fields }));
  return { cwd, review, options };
}

for (const provider of ['agy', 'google-ai-studio']) {
  for (const depth of [64, 65]) {
    test(`R19-1 ${provider} preserves masked failure diagnostics and attribution at ${depth} edges`, async t => {
      const { review } = fixture(t, provider);
      let nested = {};
      for (let i = 0; i < depth; i++) nested = { [i % 2 ? 'packet' : 'response']: nested };
      const packet = await review(request, { status: 'BLOCKED', blockers, ...nested });
      assert.throws(() => requireHaloReceipt(packet, { env }), depth === 64
        ? { outcome: 'failed_status', failedStatus: 'BLOCKED' }
        : { outcome: 'uninspected', failedStatus: 'NEEDS_INSPECTION' });
      assert.deepEqual(Object.values(packet.blockers[0]), ['cannot open file', 'cannot read dial']);
      assert.match(packet.blockers[1], /endpoint/);
      confidential(packet);
    });
  }

  test(`R19-2 ${provider} clean REVISE binds without granting acceptance`, async t => {
    const packet = await fixture(t, provider).review(request, { verdict: 'REVISE' });
    assert.equal(bindHaloAnswer(packet, request, { env }).verdict, 'REVISE');
  });

  test(`R19-2 ${provider} refuses a REVISE identity that would mask to the host ID`, async t => {
    const { review } = fixture(t, provider);
    const host = { ...request, candidate_id_or_run_id: 'review-[redacted]' };
    await assert.rejects(async () => {
      const packet = await review(host, { verdict: 'REVISE', candidate_id_or_run_id: `review-${mixed}` });
      confidential(packet);
      bindHaloAnswer(packet, host, { env });
    }, error => {
      confidential([error.message, error]);
      assert.match(error.message, /review|receipt/i);
      return true;
    });
  });

  for (const [label, runId, fields, completes] of [
    ['matching observations', 'gear', { response: { evidence_basis: ['observed [redacted]'] } }, true],
    ['matching literal marker', 'review-[redacted]', {}, true],
    ['different raw identity', 'review-[redacted]', { candidate_id_or_run_id: `review-${primary}` }, false],
    ['different URI identity', 'review-[redacted]', { candidate_id_or_run_id: `review-${mixed}` }, false],
    ['conflicting observations', 'gear', { response: { evidence_basis: [`observed ${mixed}`] } }, false],
    ['conflicting serialized observations', 'gear',
      { packet: JSON.stringify({ evidence_basis: [`observed ${query(primary)}`] }) }, false],
  ]) {
    test(`R19-2 ${provider} Track L ${label}: ${completes ? 'completes' : 'no completion or badge'}`, async t => {
      const { cwd, review } = fixture(t, provider);
      writeFileSync(join(cwd, 'gear.md'), 'yellow dial');
      const log = new LightweightLog(join(cwd, 'runs.jsonl'));
      let returned;
      const runner = new TrackRunner({ cwd, lightweightLog: log, invokeHalo: async q => {
        returned = await review(q, { milestone_id: runId, ...fields });
        return returned;
      } });
      const result = runner.runTrackL({ runId, task: 'Set yellow dial', planVersion: 'v1',
        boundedScope: ['gear.md'], acceptanceCriteria: ['dial is yellow'], piledriverMode: 'never',
        workerResult: { status: 'READY', changes_made: ['gear.md'], verification_evidence: ['checked file'] } });
      if (completes) {
        assert.equal((await result).assurance_badge, 'HALO_LIGHTWEIGHT');
        const saved = log.readAll().at(-1);
        assert.equal(saved.status, 'COMPLETED');
        assert.equal(saved.halo_review.candidate_id_or_run_id, runId);
        assert.deepEqual(saved.halo_review.reviewer_observations, ['observed [redacted]']);
      } else {
        await assert.rejects(result, error => {
          confidential([error.message, error, returned]);
          assert.match(error.message, /review|receipt/i);
          return true;
        });
        assert.deepEqual(log.readAll().filter(row => row.status === 'COMPLETED' || row.assurance_badge), []);
      }
    });
  }
}

test('R19-2 Studio Zen cannot issue a GO under a redacted result reference', async t => {
  const { options } = fixture(t, 'google-ai-studio');
  const host = { milestone_id: 'gear', plan_version: 'v1', result_ref: 'delivery-[redacted]' };
  await assert.rejects(nativeZen(host, options({ ...host, verdict: 'GO', result_ref: `delivery-${mixed}`,
    verification_evidence: ['read dial'] })), error => {
    confidential([error.message, error]);
    assert.match(error.message, /review|receipt/i);
    return true;
  });
});
