import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_DAG_SCRIPT,
  DEFAULT_LEDGER,
  DEFAULT_PACKAGE_JSON,
  DEFAULT_VNEXT_SCRIPT,
  resolveDagScript,
  resolveVnextScript,
  runNtgCommand,
} from '../scripts/ntg-command.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const COMMAND_SCRIPT = resolve(HERE, '..', 'scripts', 'ntg-command.mjs');

function directCli(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'ntg-status-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const agy = join(cwd, '.ntg', 'fake-agy');
  const env = { PATH: process.env.PATH, HOME: cwd, AGY_PATH: agy, SKIP_LIVE_TESTS: '1' };
  const call = (...args) => spawnSync(process.execPath, [COMMAND_SCRIPT, ...args], { cwd, env, encoding: 'utf8' });
  const ok = (...args) => {
    const res = call(...args);
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  };
  writeFileSync(join(cwd, 'plan.json'), JSON.stringify({ goal: 'Deliver', milestones: [
    { id: 'm1', objective: 'Add health', bounded_scope: ['health.js'], acceptance_criteria: ['works'] },
  ] }));
  ok('init', '--plan', 'plan.json');
  const install = () => writeFileSync(agy, `#!/usr/bin/env node
const fs = require('node:fs');
const role = process.env.NTG_ACTIVE_ROLE;
const arg = process.argv[2];
if (arg === '--version') console.log('1.6.4');
else if (arg === 'models') console.log('gemini-4-hydrogen-medium Gemini 4 Hydrogen (Medium)\\ngemini-4-neon-medium Gemini 4 Neon (Medium)\\nclaude-sonnet-5-5-high Claude Sonnet 5.5 (High)\\nclaude-opus-5-5-low Claude Opus 5.5 (Low)');
else {
  fs.appendFileSync(__filename + '.calls', role + ' ' + process.argv[3] + ' ' + process.argv.at(-2) + '\\n');
  const req = role === 'instinct' ? {} : JSON.parse(process.argv.at(-1).split('\\n').at(-1));
  const evidence = [{classification:'OBSERVED',criterion:'works',result:'checked'}];
  const packet = role === 'bobcat' ? {status:'READY',changes_made:['health.js'],verification_evidence:evidence}
    : role === 'strix-halo' ? {...req,verdict:'ACCEPT',evidence_basis:['observed health']}
    : role === 'instinct' ? {recommendation:'check scope'}
    : {milestone_id:req.milestone_id,plan_version:req.plan_version,result_ref:req.result_ref,verdict:'GO',verification_evidence:evidence};
  console.log(JSON.stringify({status:'SUCCESS',response:JSON.stringify(packet)}));
}
`, { mode: 0o755 });
  return { cwd, agy, env, call, ok, install };
}

for (const mode of ['missing', 'installed', 'google-ai-studio', 'auto', 'opt-out']) {
  test(`direct CLI notice and provider: ${mode}`, t => {
    const { cwd, agy, env, call, ok, install } = directCli(t);
    if (mode === 'installed') install();
    if (mode === 'opt-out') env.NTG_SUBAGENTS = '';
    if (['google-ai-studio', 'auto'].includes(mode)) env.NTG_PROVIDER = mode;
    for (const action of ['begin', 'status']) {
      const res = call(action);
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stderr, mode === 'missing' && action === 'begin'
        ? 'Install the agy CLI to use Zen with Sonnet 5.5 High.\n' : '');
      const session = JSON.parse(res.stdout).state.direct_sessions.at(-1);
      if (mode === 'installed') assert.equal(session.agy_cli_available, true);
      if (mode !== 'missing') assert.equal(session.instinct, undefined);
    }
    if (mode === 'installed') {
      writeFileSync(join(cwd, 'health.js'), 'ok');
      writeFileSync(join(cwd, '.ntg/packet.json'), JSON.stringify({ changes_made: ['health.js'],
        verification_evidence: [{ classification: 'OBSERVED', criterion: 'works', result: 'ok' }] }));
      assert.equal(ok('submit', '--packet', '.ntg/packet.json').verified, true);
      const alt = spawnSync(process.execPath, [DEFAULT_VNEXT_SCRIPT, 'alt', '--ledger', DEFAULT_LEDGER,
        '--task', 'check'], { cwd, env, encoding: 'utf8' });
      assert.equal(alt.status, 0, alt.stderr);
      assert.match(readFileSync(`${agy}.calls`, 'utf8'), /zen claude-sonnet-5-5-high -p\ninstinct claude-opus-5-5-low --print/);
    }
  });
}

test('status reports latest lightweight run for this ledger without promoting it', t => {
  const { cwd, ok, install } = directCli(t);
  install();
  const before = ok('status');
  ok('init', '--plan', 'plan.json', '--ledger', '.ntg/other.json');
  writeFileSync(join(cwd, 'health.js'), 'ok');
  ok('run', '--plan', 'plan.json', '--track', 'L', '--milestone', 'm1', '--task', 'Implement health');
  const status = ok('status');
  assert.match(status.state.next_action, /lightweight run finished.*no delegation/i);
  assert.deepEqual(status.state.completed_milestones, []);
  assert.deepEqual(ok('status', '--ledger', '.ntg/other.json'), before);
  const summary = JSON.stringify(status.lightweight);
  for (const text of ['Track L', 'Implement health', 'COMPLETED', 'gemini-4-hydrogen-medium',
    'health.js', 'gemini-4-neon-medium', 'ACCEPT', 'Started', 'duration']) assert.ok(summary.includes(text), text);
  const log = join(cwd, '.ntg/lightweight-runs.jsonl');
  for (const status of ['REFUSED', 'ABANDONED']) {
    writeFileSync(log, JSON.stringify({ track: 'L', run_id: 'm1', status }) + '\n', { flag: 'a' });
    assert.match(JSON.stringify(ok('status').lightweight), new RegExp(status));
  }
  writeFileSync(log, '{bad\n', { flag: 'a' });
  const damaged = ok('status');
  assert.match(damaged.lightweight_warning, /malformed/i);
  assert.equal(damaged.state.next_action, before.state.next_action);
  assert.match(JSON.stringify(damaged.lightweight), /ABANDONED/);
});

for (const cmd of ['status', 'resume', 'graph']) {
  test(`read-only ${cmd} leaves nonexistent directory absent`, t => {
    const { cwd, call } = directCli(t);
    const res = call(cmd, '--ledger', 'absent/ledger.json');
    assert.equal(res.status, 1);
    assert.equal(existsSync(join(cwd, 'absent')), false);
  });
}

function createTestHarness() {
  const tempDir = mkdtempSync(join(tmpdir(), 'ntg-cmd-test-'));
  const logFile = join(tempDir, 'stub-invocations.jsonl');
  const stubScript = join(tempDir, 'stub-runner.mjs');

  const stubCode = `import { appendFileSync } from 'node:fs';
import process from 'node:process';

const logFile = process.env.STUB_LOG_FILE;
if (logFile) {
  const entry = JSON.stringify({
    argv: process.argv.slice(2),
    cmd: process.argv[2],
  }) + '\\n';
  appendFileSync(logFile, entry);
}

const cmd = process.argv[2];
if (cmd === 'status' && process.env.STUB_STATUS_EXIT) {
  process.exit(Number(process.env.STUB_STATUS_EXIT));
}
if (cmd === 'run' && process.env.STUB_RUN_EXIT) {
  process.exit(Number(process.env.STUB_RUN_EXIT));
}
if (process.env.STUB_EXIT_CODE) {
  process.exit(Number(process.env.STUB_EXIT_CODE));
}
if (process.env.STUB_SIGNAL) {
  process.kill(process.pid, process.env.STUB_SIGNAL);
}
process.exit(0);
`;
  writeFileSync(stubScript, stubCode, 'utf8');

  function readInvocations() {
    if (!existsSync(logFile)) return [];
    const content = readFileSync(logFile, 'utf8').trim();
    if (!content) return [];
    return content.split('\n').filter(Boolean).map((line) => JSON.parse(line));
  }

  function cleanup() {
    rmSync(tempDir, { recursive: true, force: true });
  }

  return { tempDir, logFile, stubScript, readInvocations, cleanup };
}

test('resolveVnextScript returns default script or respects NTG_VNEXT_SCRIPT', () => {
  const original = process.env.NTG_VNEXT_SCRIPT;
  try {
    delete process.env.NTG_VNEXT_SCRIPT;
    assert.equal(resolveVnextScript(), DEFAULT_VNEXT_SCRIPT);

    process.env.NTG_VNEXT_SCRIPT = '/custom/path/to/vnext.mjs';
    assert.equal(resolveVnextScript(), '/custom/path/to/vnext.mjs');
  } finally {
    if (original !== undefined) {
      process.env.NTG_VNEXT_SCRIPT = original;
    } else {
      delete process.env.NTG_VNEXT_SCRIPT;
    }
  }
});

test('resolveDagScript returns default script or respects NTG_DAG_SCRIPT', () => {
  const original = process.env.NTG_DAG_SCRIPT;
  try {
    delete process.env.NTG_DAG_SCRIPT;
    assert.equal(resolveDagScript(), DEFAULT_DAG_SCRIPT);

    process.env.NTG_DAG_SCRIPT = '/custom/path/to/dag-view.mjs';
    assert.equal(resolveDagScript(), '/custom/path/to/dag-view.mjs');
  } finally {
    if (original !== undefined) {
      process.env.NTG_DAG_SCRIPT = original;
    } else {
      delete process.env.NTG_DAG_SCRIPT;
    }
  }
});

test('fresh initialization (init): calls init with --plan and --ledger', () => {
  const harness = createTestHarness();
  try {
    const exitCode = runNtgCommand(
      ['init', '--plan', 'custom-plan.json', '--ledger', 'custom-ledger.json'],
      {
        vnextScript: harness.stubScript,
        env: { STUB_LOG_FILE: harness.logFile },
        stdio: 'pipe',
      }
    );
    assert.equal(exitCode, 0);

    const invocations = harness.readInvocations();
    assert.equal(invocations.length, 1);
    assert.deepEqual(invocations[0].argv, [
      'init',
      '--ledger',
      'custom-ledger.json',
      '--plan',
      'custom-plan.json',
    ]);
  } finally {
    harness.cleanup();
  }
});

test('fresh initialization (init): uses default ledger when --ledger is omitted', () => {
  const harness = createTestHarness();
  try {
    const exitCode = runNtgCommand(['init', '--plan', 'plan.json'], {
      vnextScript: harness.stubScript,
      env: { STUB_LOG_FILE: harness.logFile },
      stdio: 'pipe',
    });
    assert.equal(exitCode, 0);

    const invocations = harness.readInvocations();
    assert.equal(invocations.length, 1);
    assert.deepEqual(invocations[0].argv, [
      'init',
      '--ledger',
      DEFAULT_LEDGER,
      '--plan',
      'plan.json',
    ]);
  } finally {
    harness.cleanup();
  }
});

test('init requires --plan argument and exits 1 if omitted', () => {
  const harness = createTestHarness();
  try {
    const exitCode = runNtgCommand(['init', '--ledger', 'my-ledger.json'], {
      vnextScript: harness.stubScript,
      env: { STUB_LOG_FILE: harness.logFile },
      stdio: 'pipe',
    });
    assert.equal(exitCode, 1);

    const invocations = harness.readInvocations();
    assert.equal(invocations.length, 0, 'stub runner should not be invoked');
  } finally {
    harness.cleanup();
  }
});

test('status: invokes status with default or specified ledger', () => {
  const harness = createTestHarness();
  try {
    // Default ledger
    let exitCode = runNtgCommand(['status'], {
      vnextScript: harness.stubScript,
      env: { STUB_LOG_FILE: harness.logFile },
      stdio: 'pipe',
    });
    assert.equal(exitCode, 0);

    // Specified ledger
    exitCode = runNtgCommand(['status', '--ledger', 'custom-ledger.json'], {
      vnextScript: harness.stubScript,
      env: { STUB_LOG_FILE: harness.logFile },
      stdio: 'pipe',
    });
    assert.equal(exitCode, 0);

    const invocations = harness.readInvocations();
    assert.equal(invocations.length, 2);
    assert.deepEqual(invocations[0].argv, ['status', '--ledger', DEFAULT_LEDGER]);
    assert.deepEqual(invocations[1].argv, ['status', '--ledger', 'custom-ledger.json']);
  } finally {
    harness.cleanup();
  }
});

test('run: forwards options and ledger to runner', () => {
  const harness = createTestHarness();
  try {
    const exitCode = runNtgCommand(
      ['run', '--ledger', 'run-ledger.json', '--milestone', 'm1', '--timeout', '120'],
      {
        vnextScript: harness.stubScript,
        env: { STUB_LOG_FILE: harness.logFile },
        stdio: 'pipe',
      }
    );
    assert.equal(exitCode, 0);

    const invocations = harness.readInvocations();
    assert.equal(invocations.length, 1);
    assert.deepEqual(invocations[0].argv, [
      'run',
      '--ledger',
      'run-ledger.json',
      '--milestone',
      'm1',
      '--timeout',
      '120',
    ]);
  } finally {
    harness.cleanup();
  }
});

test('resume: runs status then run --all when status succeeds', () => {
  const harness = createTestHarness();
  try {
    const exitCode = runNtgCommand(['resume', '--ledger', 'resume-ledger.json'], {
      vnextScript: harness.stubScript,
      env: { STUB_LOG_FILE: harness.logFile },
      stdio: 'pipe',
    });
    assert.equal(exitCode, 0);

    const invocations = harness.readInvocations();
    assert.equal(invocations.length, 2);
    assert.deepEqual(invocations[0].argv, ['status', '--ledger', 'resume-ledger.json']);
    assert.deepEqual(invocations[1].argv, ['run', '--ledger', 'resume-ledger.json', '--all']);
  } finally {
    harness.cleanup();
  }
});

test('resume: propagates nonzero status exit (1 and 2) and halts without calling run', () => {
  const harness1 = createTestHarness();
  try {
    const exitCode1 = runNtgCommand(['resume'], {
      vnextScript: harness1.stubScript,
      env: { STUB_LOG_FILE: harness1.logFile, STUB_STATUS_EXIT: '1' },
      stdio: 'pipe',
    });
    assert.equal(exitCode1, 1);

    const invocations1 = harness1.readInvocations();
    assert.equal(invocations1.length, 1);
    assert.equal(invocations1[0].cmd, 'status');
  } finally {
    harness1.cleanup();
  }

  const harness2 = createTestHarness();
  try {
    const exitCode2 = runNtgCommand(['resume'], {
      vnextScript: harness2.stubScript,
      env: { STUB_LOG_FILE: harness2.logFile, STUB_STATUS_EXIT: '2' },
      stdio: 'pipe',
    });
    assert.equal(exitCode2, 2);

    const invocations2 = harness2.readInvocations();
    assert.equal(invocations2.length, 1);
    assert.equal(invocations2[0].cmd, 'status');
  } finally {
    harness2.cleanup();
  }
});

test('graph: spawns dag-view with custom ledger and --watch', () => {
  const harness = createTestHarness();
  try {
    const exitCode = runNtgCommand(
      ['graph', '--ledger', 'custom-ledger.json', '--watch'],
      {
        dagScript: harness.stubScript,
        env: { STUB_LOG_FILE: harness.logFile },
        stdio: 'pipe',
      }
    );
    assert.equal(exitCode, 0);

    const invocations = harness.readInvocations();
    assert.equal(invocations.length, 1);
    assert.deepEqual(invocations[0].argv, [
      '--ledger',
      'custom-ledger.json',
      '--watch',
    ]);
  } finally {
    harness.cleanup();
  }
});

test('graph: uses default ledger when --ledger is omitted', () => {
  const harness = createTestHarness();
  try {
    const exitCode = runNtgCommand(['graph'], {
      dagScript: harness.stubScript,
      env: { STUB_LOG_FILE: harness.logFile },
      stdio: 'pipe',
    });
    assert.equal(exitCode, 0);

    const invocations = harness.readInvocations();
    assert.equal(invocations.length, 1);
    assert.deepEqual(invocations[0].argv, [
      '--ledger',
      DEFAULT_LEDGER,
    ]);
  } finally {
    harness.cleanup();
  }
});

test('graph: missing ledger exits with non-zero code and writes ntg-dag error to stderr', () => {
  const nonExistent = resolve(HERE, 'fixtures', 'non-existent.ledger.json');
  const res = spawnSync(
    process.execPath,
    [COMMAND_SCRIPT, 'graph', '--ledger', nonExistent],
    { encoding: 'utf8' }
  );
  assert.equal(res.status, 1);
  assert.match(res.stderr, /ntg-dag:/);
});

test('argv / path behavior with spaces preserves exact path elements', () => {
  const harness = createTestHarness();
  try {
    const ledgerWithSpaces = 'dir with spaces/my ledger.json';
    const planWithSpaces = 'another dir with spaces/my plan.json';

    const exitCode = runNtgCommand(
      ['init', '--ledger', ledgerWithSpaces, '--plan', planWithSpaces],
      {
        vnextScript: harness.stubScript,
        env: { STUB_LOG_FILE: harness.logFile },
        stdio: 'pipe',
      }
    );
    assert.equal(exitCode, 0);

    const invocations = harness.readInvocations();
    assert.equal(invocations.length, 1);
    assert.deepEqual(invocations[0].argv, [
      'init',
      '--ledger',
      ledgerWithSpaces,
      '--plan',
      planWithSpaces,
    ]);
    assert.equal(invocations[0].argv[2], ledgerWithSpaces);
    assert.equal(invocations[0].argv[4], planWithSpaces);
  } finally {
    harness.cleanup();
  }
});

test('exit code propagation: runner codes 1 and 2 propagate directly', () => {
  const harness = createTestHarness();
  try {
    let exitCode = runNtgCommand(['status'], {
      vnextScript: harness.stubScript,
      env: { STUB_LOG_FILE: harness.logFile, STUB_EXIT_CODE: '1' },
      stdio: 'pipe',
    });
    assert.equal(exitCode, 1);

    exitCode = runNtgCommand(['status'], {
      vnextScript: harness.stubScript,
      env: { STUB_LOG_FILE: harness.logFile, STUB_EXIT_CODE: '2' },
      stdio: 'pipe',
    });
    assert.equal(exitCode, 2);
  } finally {
    harness.cleanup();
  }
});

test('no ledger writing: ntg-command does not create or write ledger files directly', () => {
  const harness = createTestHarness();
  try {
    const nonExistentLedger = join(harness.tempDir, 'nested', 'non-existent.json');
    assert.equal(existsSync(nonExistentLedger), false);

    const exitCode = runNtgCommand(
      ['init', '--plan', 'plan.json', '--ledger', nonExistentLedger],
      {
        vnextScript: harness.stubScript,
        env: { STUB_LOG_FILE: harness.logFile },
        stdio: 'pipe',
      }
    );
    assert.equal(exitCode, 0);
    assert.equal(
      existsSync(nonExistentLedger),
      false,
      'ntg-command must never create or write ledger files directly'
    );
  } finally {
    harness.cleanup();
  }
});

test('direct CLI invocation: runs spawnSync on ntg-command.mjs with NTG_VNEXT_SCRIPT', () => {
  const harness = createTestHarness();
  try {
    const res = spawnSync(
      process.execPath,
      [COMMAND_SCRIPT, 'status', '--ledger', 'cli-ledger.json'],
      {
        env: {
          ...process.env,
          NTG_VNEXT_SCRIPT: harness.stubScript,
          STUB_LOG_FILE: harness.logFile,
        },
        encoding: 'utf8',
      }
    );
    assert.equal(res.status, 0, res.stderr);

    const invocations = harness.readInvocations();
    assert.equal(invocations.length, 1);
    assert.deepEqual(invocations[0].argv, ['status', '--ledger', 'cli-ledger.json']);

    // Direct invocation with unknown command exits 1
    const badRes = spawnSync(process.execPath, [COMMAND_SCRIPT, 'invalid-cmd'], {
      encoding: 'utf8',
    });
    assert.equal(badRes.status, 1);
    assert.match(badRes.stderr, /Unknown command: invalid-cmd/);
    assert.match(badRes.stderr, /<init\|begin\|assist\|submit\|finish-halo\|status\|run\|resume\|review\|recover\|graph\|version>/);
    assert.match(badRes.stderr, /graph\s+\[--ledger <path>\]/);
  } finally {
    harness.cleanup();
  }
});

test('direct CLI invocation: graph forwards arguments using NTG_DAG_SCRIPT', () => {
  const harness = createTestHarness();
  try {
    const res = spawnSync(
      process.execPath,
      [COMMAND_SCRIPT, 'graph', '--ledger', 'cli-dag-ledger.json', '--watch'],
      {
        env: {
          ...process.env,
          NTG_DAG_SCRIPT: harness.stubScript,
          STUB_LOG_FILE: harness.logFile,
        },
        encoding: 'utf8',
      }
    );
    assert.equal(res.status, 0, res.stderr);

    const invocations = harness.readInvocations();
    assert.equal(invocations.length, 1);
    assert.deepEqual(invocations[0].argv, [
      '--ledger',
      'cli-dag-ledger.json',
      '--watch',
    ]);
  } finally {
    harness.cleanup();
  }
});

test('signal-killed runner exits nonzero instead of 0', () => {
  const harness = createTestHarness();
  try {
    const code = runNtgCommand(['status', '--ledger', 'sig-ledger.json'], {
      vnextScript: harness.stubScript,
      env: { STUB_SIGNAL: 'SIGKILL' },
      stdio: 'pipe',
    });
    assert.notEqual(code, 0);
  } finally {
    harness.cleanup();
  }
});

test('help and invalid option handling', () => {
  // Help flag returns 0 and usage mentions graph and --watch
  let helpOut = '';
  const helpCode = runNtgCommand(['--help'], {
    stdout: {
      write(chunk) {
        helpOut += chunk;
      },
    },
    stdio: 'pipe',
  });
  assert.equal(helpCode, 0);
  assert.match(helpOut, /<init\|begin\|assist\|submit\|finish-halo\|status\|run\|resume\|review\|recover\|graph\|version>/);
  assert.match(helpOut, /graph\s+\[--ledger <path>\]/);
  assert.match(helpOut, /--watch\s+Watch mode for graph/);
  assert.match(helpOut, /version\s+Show native-gravity version/);

  // Missing arguments returns 1
  let errOut = '';
  const emptyCode = runNtgCommand([], {
    stderr: {
      write(chunk) {
        errOut += chunk;
      },
    },
    stdio: 'pipe',
  });
  assert.equal(emptyCode, 1);
  assert.match(errOut, /<init\|begin\|assist\|submit\|finish-halo\|status\|run\|resume\|review\|recover\|graph\|version>/);

  // Incomplete options return 1
  const badLedgerCode = runNtgCommand(['status', '--ledger'], { stdio: 'pipe' });
  assert.equal(badLedgerCode, 1);

  const badPlanCode = runNtgCommand(['init', '--plan'], { stdio: 'pipe' });
  assert.equal(badPlanCode, 1);
});

test('version subcommand writes package.json version and exits 0', () => {
  const pkg = JSON.parse(readFileSync(DEFAULT_PACKAGE_JSON, 'utf8'));

  let out = '';
  const code = runNtgCommand(['version'], {
    stdout: {
      write(chunk) {
        out += chunk;
      },
    },
    stdio: 'pipe',
  });
  assert.equal(code, 0);
  assert.equal(out, `${pkg.version}\n`);
});

test('version subcommand direct CLI invocation prints package version and exits 0', () => {
  const pkg = JSON.parse(readFileSync(DEFAULT_PACKAGE_JSON, 'utf8'));

  const res = spawnSync(process.execPath, [COMMAND_SCRIPT, 'version'], {
    encoding: 'utf8',
  });
  assert.equal(res.status, 0);
  assert.equal(res.stdout, `${pkg.version}\n`);
  assert.equal(res.stderr, '');
});

test('version subcommand handles missing or invalid package.json cleanly', () => {
  let err = '';
  const code = runNtgCommand(['version'], {
    packageJsonPath: '/nonexistent/package.json',
    stderr: {
      write(chunk) {
        err += chunk;
      },
    },
    stdio: 'pipe',
  });
  assert.equal(code, 1);
  assert.match(err, /Error reading package version:/);
});

test('review: invokes review with default or specified ledger and passes --milestone through', () => {
  const harness = createTestHarness();
  try {
    let exitCode = runNtgCommand(['review'], {
      vnextScript: harness.stubScript,
      env: { STUB_LOG_FILE: harness.logFile },
      stdio: 'pipe',
    });
    assert.equal(exitCode, 0);

    exitCode = runNtgCommand(
      ['review', '--ledger', 'custom-ledger.json', '--milestone', 'm2'],
      {
        vnextScript: harness.stubScript,
        env: { STUB_LOG_FILE: harness.logFile },
        stdio: 'pipe',
      }
    );
    assert.equal(exitCode, 0);

    const invocations = harness.readInvocations();
    assert.equal(invocations.length, 2);
    assert.deepEqual(invocations[0].argv, ['review', '--ledger', DEFAULT_LEDGER]);
    assert.deepEqual(invocations[1].argv, [
      'review',
      '--ledger',
      'custom-ledger.json',
      '--milestone',
      'm2',
    ]);
  } finally {
    harness.cleanup();
  }
});


test('run: forwards NTG 2.0 --track option to runner', () => {
  const harness = createTestHarness();
  try {
    const exitCode = runNtgCommand(['run', '--track', 'L'], {
      vnextScript: harness.stubScript,
      env: { STUB_LOG_FILE: harness.logFile },
      stdio: 'pipe',
    });
    assert.equal(exitCode, 0);
    const invocations = harness.readInvocations();
    assert.equal(invocations.length, 1);
    assert.deepEqual(invocations[0].argv, ['run', '--ledger', DEFAULT_LEDGER, '--track', 'L']);
  } finally {
    harness.cleanup();
  }
});

test('run and resume: enforce interactive Steamroller planning decision via NTG_REQUIRE_PLANNING_DECISION and forward decision flags', () => {
  const harness = createTestHarness();
  try {
    const calls = [];
    const exitCode = runNtgCommand(
      [
        'run',
        '--track',
        'M',
        '--planning-decision',
        'PROCEED',
        '--planning-decision-digest',
        'sha256:abc123',
        '--planning-decision-note',
        'Verified by Steamroller',
      ],
      {
        vnextScript: harness.stubScript,
        env: { STUB_LOG_FILE: harness.logFile },
        stdio: 'pipe',
        spawnSync: (cmd, args, opts) => {
          calls.push({ args, env: opts.env });
          return { status: 0 };
        },
      }
    );
    assert.equal(exitCode, 0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].env.NTG_REQUIRE_PLANNING_DECISION, '1');
    assert.deepEqual(calls[0].args.slice(1), [
      'run',
      '--ledger',
      DEFAULT_LEDGER,
      '--track',
      'M',
      '--planning-decision',
      'PROCEED',
      '--planning-decision-digest',
      'sha256:abc123',
      '--planning-decision-note',
      'Verified by Steamroller',
    ]);

    const resumeCalls = [];
    const resumeCode = runNtgCommand(
      ['resume', '--planning-decision', 'PROCEED', '--planning-decision-digest', 'sha256:def456'],
      {
        vnextScript: harness.stubScript,
        env: { STUB_LOG_FILE: harness.logFile },
        stdio: 'pipe',
        spawnSync: (cmd, args, opts) => {
          resumeCalls.push({ args, env: opts.env });
          return { status: 0 };
        },
      }
    );
    assert.equal(resumeCode, 0);
    assert.equal(resumeCalls.length, 2);
    assert.equal(resumeCalls[1].env.NTG_REQUIRE_PLANNING_DECISION, '1');
    assert.deepEqual(resumeCalls[1].args.slice(1), [
      'run',
      '--ledger',
      DEFAULT_LEDGER,
      '--all',
      '--planning-decision',
      'PROCEED',
      '--planning-decision-digest',
      'sha256:def456',
    ]);
  } finally {
    harness.cleanup();
  }
});

test('run, resume, and --help support and forward --piledriver <auto|always|never>', () => {
  const helpOut = [];
  const helpCode = runNtgCommand(['--help'], {
    stdout: { write: (chunk) => helpOut.push(chunk) },
  });
  assert.equal(helpCode, 0);
  assert.match(helpOut.join(''), /--piledriver <auto\|always\|never>/);

  const runCalls = [];
  const runCode = runNtgCommand(['run', '--piledriver', 'always', '--track', 'S'], {
    vnextScript: '/stub/ntg-vnext.mjs',
    stdio: 'pipe',
    spawnSync: (_cmd, args, opts) => {
      runCalls.push({ args, env: opts.env });
      return { status: 0 };
    },
  });
  assert.equal(runCode, 0);
  assert.equal(runCalls.length, 1);
  assert.deepEqual(runCalls[0].args.slice(1), [
    'run',
    '--ledger',
    DEFAULT_LEDGER,
    '--piledriver',
    'always',
    '--track',
    'S',
  ]);

  const resumeCalls = [];
  const resumeCode = runNtgCommand(['resume', '--piledriver', 'never'], {
    vnextScript: '/stub/ntg-vnext.mjs',
    stdio: 'pipe',
    spawnSync: (_cmd, args, opts) => {
      resumeCalls.push({ args, env: opts.env });
      return { status: 0 };
    },
  });
  assert.equal(resumeCode, 0);
  assert.equal(resumeCalls.length, 2);
  assert.deepEqual(resumeCalls[0].args.slice(1), ['status', '--ledger', DEFAULT_LEDGER]);
  assert.deepEqual(resumeCalls[1].args.slice(1), [
    'run',
    '--ledger',
    DEFAULT_LEDGER,
    '--all',
    '--piledriver',
    'never',
  ]);
});

test('--help documents --provider and commands forward --provider <agy|google-ai-studio|auto> accurately', () => {
  const helpOut = [];
  const helpCode = runNtgCommand(['--help'], {
    stdout: { write: (chunk) => helpOut.push(chunk) },
  });
  assert.equal(helpCode, 0);
  assert.match(helpOut.join(''), /--provider <agy\|google-ai-studio\|auto>/);

  // init forwards --provider <val>
  const initCalls = [];
  const initCode = runNtgCommand(['init', '--plan', 'p.json', '--provider', 'google-ai-studio'], {
    vnextScript: '/stub/ntg-vnext.mjs',
    stdio: 'pipe',
    spawnSync: (_cmd, args, opts) => {
      initCalls.push({ args, env: opts.env });
      return { status: 0 };
    },
  });
  assert.equal(initCode, 0);
  assert.deepEqual(initCalls[0].args.slice(1), [
    'init',
    '--ledger',
    DEFAULT_LEDGER,
    '--plan',
    'p.json',
    '--provider',
    'google-ai-studio',
  ]);

  // run forwards --provider=auto
  const runCalls = [];
  const runCode = runNtgCommand(['run', '--provider=auto', '--track', 'S'], {
    vnextScript: '/stub/ntg-vnext.mjs',
    stdio: 'pipe',
    spawnSync: (_cmd, args, opts) => {
      runCalls.push({ args, env: opts.env });
      return { status: 0 };
    },
  });
  assert.equal(runCode, 0);
  assert.deepEqual(runCalls[0].args.slice(1), [
    'run',
    '--ledger',
    DEFAULT_LEDGER,
    '--provider',
    'auto',
    '--track',
    'S',
  ]);

  // review forwards --provider
  const reviewCalls = [];
  const reviewCode = runNtgCommand(['review', '--provider', 'google-ai-studio', '--milestone', 'm1'], {
    vnextScript: '/stub/ntg-vnext.mjs',
    stdio: 'pipe',
    spawnSync: (_cmd, args, opts) => {
      reviewCalls.push({ args, env: opts.env });
      return { status: 0 };
    },
  });
  assert.equal(reviewCode, 0);
  assert.deepEqual(reviewCalls[0].args.slice(1), [
    'review',
    '--ledger',
    DEFAULT_LEDGER,
    '--provider',
    'google-ai-studio',
    '--milestone',
    'm1',
  ]);

  // resume forwards --provider on the run step only (status stays unchanged)
  const resumeCalls = [];
  const resumeCode = runNtgCommand(['resume', '--provider', 'google-ai-studio'], {
    vnextScript: '/stub/ntg-vnext.mjs',
    stdio: 'pipe',
    spawnSync: (_cmd, args, opts) => {
      resumeCalls.push({ args, env: opts.env });
      return { status: 0 };
    },
  });
  assert.equal(resumeCode, 0);
  assert.equal(resumeCalls.length, 2);
  assert.deepEqual(resumeCalls[0].args.slice(1), ['status', '--ledger', DEFAULT_LEDGER]);
  assert.deepEqual(resumeCalls[1].args.slice(1), [
    'run',
    '--ledger',
    DEFAULT_LEDGER,
    '--all',
    '--provider',
    'google-ai-studio',
  ]);

  // graph does NOT pass --provider to dag-view
  const graphCalls = [];
  const graphCode = runNtgCommand(['graph', '--provider', 'google-ai-studio', '--once'], {
    dagScript: '/stub/dag-view.mjs',
    stdio: 'pipe',
    isTTY: false,
    spawnSync: (_cmd, args) => {
      graphCalls.push(args);
      return { status: 0 };
    },
  });
  assert.equal(graphCode, 0);
  assert.deepEqual(graphCalls[0].slice(1), ['--ledger', DEFAULT_LEDGER]);
});

test('--provider fails closed on missing or invalid value (redacting API key) and preserves default argv + NTG_PROVIDER env when omitted', () => {
  const secret = 'AIzaSyCmdSecret+Key=4242';
  const missingErr = [];
  const missingCode = runNtgCommand(['run', '--provider'], {
    stderr: { write: (chunk) => missingErr.push(chunk) },
    stdio: 'pipe',
    spawnSync: () => { throw new Error('spawn must not run on missing --provider'); },
  });
  assert.equal(missingCode, 1);
  assert.match(missingErr.join(''), /--provider requires a value/);

  const invalidErr = [];
  const invalidCode = runNtgCommand(['run', '--provider', `bad-${secret}`], {
    stderr: { write: (chunk) => invalidErr.push(chunk) },
    env: { GOOGLE_AI_STUDIO_API_KEY: secret },
    stdio: 'pipe',
    spawnSync: () => { throw new Error('spawn must not run on invalid --provider'); },
  });
  assert.equal(invalidCode, 1);
  assert.match(invalidErr.join(''), /Unknown provider/);
  assert.equal(invalidErr.join('').includes(secret), false, 'API key must be redacted from stderr');

  // Omitting --provider preserves exact argv without injecting --provider and forwards NTG_PROVIDER via env
  const envCalls = [];
  const envCode = runNtgCommand(['run', '--track', 'S'], {
    vnextScript: '/stub/ntg-vnext.mjs',
    env: { NTG_PROVIDER: 'google-ai-studio' },
    stdio: 'pipe',
    spawnSync: (_cmd, args, opts) => {
      envCalls.push({ args, env: opts.env });
      return { status: 0 };
    },
  });
  assert.equal(envCode, 0);
  assert.deepEqual(envCalls[0].args.slice(1), ['run', '--ledger', DEFAULT_LEDGER, '--track', 'S']);
  assert.equal(envCalls[0].env.NTG_PROVIDER, 'google-ai-studio');
});
