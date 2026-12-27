import { test } from 'node:test';
import { createStubAgyScript } from './fixtures/agy-install-stub.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
const INSTALLER_SCRIPT = join(REPO_ROOT, 'scripts', 'npm-install.mjs');
const LIVE_HOME = homedir();
const LIVE_GEMINI = join(LIVE_HOME, '.gemini');

function createHarness() {
  const tempDir = mkdtempSync(join(tmpdir(), 'ntg-npm-install-test-'));
  const repoStampPath = join(REPO_ROOT, '.ntg-postinstall-applied');
  const hadRepoStamp = existsSync(repoStampPath);
  const tempHome = join(tempDir, 'home');
  mkdirSync(tempHome, { recursive: true });

  const binDir = join(tempDir, 'bin');
  mkdirSync(binDir, { recursive: true });

  const emptyBinDir = join(tempDir, 'empty-bin');
  mkdirSync(emptyBinDir, { recursive: true });

  const agyPath = join(binDir, 'agy');
  writeFileSync(agyPath, createStubAgyScript(), 'utf8');
  chmodSync(agyPath, 0o755);

  const logFile = join(tempDir, 'agy-invocations.jsonl');

  function runInstaller(args = [], extraEnv = {}, runOptions = {}) {
    const env = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      HOME: tempHome,
      STUB_AGY_LOG_FILE: logFile,
      ...extraEnv,
    };
    delete env.NTG_RUNNER_CHAIN;
    delete env.NTG_SUPERVISOR_LEDGER;
    delete env.NTG_SUPERVISOR_PID;

    return spawnSync(process.execPath, [INSTALLER_SCRIPT, ...args], {
      cwd: REPO_ROOT,
      env,
      encoding: 'utf8',
      ...runOptions,
    });
  }

  function runInstallerWithoutAgy(args = [], extraEnv = {}) {
    const env = {
      ...process.env,
      PATH: emptyBinDir,
      HOME: tempHome,
      STUB_AGY_LOG_FILE: logFile,
      ...extraEnv,
    };
    delete env.NTG_RUNNER_CHAIN;
    delete env.NTG_SUPERVISOR_LEDGER;
    delete env.NTG_SUPERVISOR_PID;

    return spawnSync(process.execPath, [INSTALLER_SCRIPT, ...args], {
      cwd: REPO_ROOT,
      env,
      encoding: 'utf8',
    });
  }

  function readInvocations() {
    if (!existsSync(logFile)) return [];
    const content = readFileSync(logFile, 'utf8').trim();
    if (!content) return [];
    return content.split('\n').filter(Boolean).map((line) => JSON.parse(line));
  }

  function assertNoLiveGeminiTouched() {
    const invocations = readInvocations();
    for (const inv of invocations) {
      assert.equal(inv.env_home, tempHome, 'stub agy received temporary HOME');
      assert.notEqual(inv.env_home, LIVE_HOME, 'stub agy never received live HOME');
      assert.notEqual(inv.env_home, LIVE_GEMINI, 'stub agy never received live .gemini');
    }
  }

  function cleanup() {
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors in tests
    }
    if (!hadRepoStamp && existsSync(repoStampPath)) {
      try {
        rmSync(repoStampPath, { force: true });
      } catch {
        // ignore cleanup errors in tests
      }
    }
  }

  return {
    tempDir,
    tempHome,
    binDir,
    emptyBinDir,
    logFile,
    runInstaller,
    runInstallerWithoutAgy,
    readInvocations,
    assertNoLiveGeminiTouched,
    cleanup,
  };
}

test('fresh install: default invocation lists before installing and verifying', () => {
  const h = createHarness();
  try {
    const res = h.runInstaller([]);
    assert.equal(res.status, 0, `failed with stderr: ${res.stderr}`);

    const calls = h.readInvocations();
    assert.equal(calls.length, 4);
    assert.deepEqual(calls[0].argv, ['--version']);
    assert.deepEqual(calls[1].argv, ['plugin', 'list', '--json']);
    assert.deepEqual(calls[2].argv, ['plugin', 'install', REPO_ROOT]);
    assert.deepEqual(calls[3].argv, ['plugin', 'list', '--json']);

    h.assertNoLiveGeminiTouched();
  } finally {
    h.cleanup();
  }
});

test('fresh install: explicit install skips missing plugin uninstall', () => {
  const h = createHarness();
  try {
    const res = h.runInstaller(['install']);
    assert.equal(res.status, 0, `failed with stderr: ${res.stderr}`);

    const calls = h.readInvocations();
    assert.equal(calls.length, 4);
    assert.deepEqual(calls[0].argv, ['--version']);
    assert.deepEqual(calls[1].argv, ['plugin', 'list', '--json']);
    assert.deepEqual(calls[2].argv, ['plugin', 'install', REPO_ROOT]);
    assert.deepEqual(calls[3].argv, ['plugin', 'list', '--json']);

    h.assertNoLiveGeminiTouched();
  } finally {
    h.cleanup();
  }
});

test('upgrade: reinstall and update --no-self-update remove an installed plugin', () => {
  for (const args of [['reinstall'], ['update', '--no-self-update']]) {
    const h = createHarness();
    try {
      const res = h.runInstaller(args, { STUB_AGY_INITIAL: 'enabled' });
      assert.equal(res.status, 0, `args ${args.join(' ')} failed with stderr: ${res.stderr}`);

      const calls = h.readInvocations();
      assert.equal(calls.length, 5);
      assert.deepEqual(calls[0].argv, ['--version']);
      assert.deepEqual(calls[1].argv, ['plugin', 'list', '--json']);
      assert.deepEqual(calls[2].argv, ['plugin', 'uninstall', 'native-gravity']);
      assert.deepEqual(calls[3].argv, ['plugin', 'install', REPO_ROOT]);
      assert.deepEqual(calls[4].argv, ['plugin', 'list', '--json']);

      h.assertNoLiveGeminiTouched();
    } finally {
      h.cleanup();
    }
  }
});

test('disabled installation is removed before replacing and enabling it', () => {
  const h = createHarness();
  try {
    const res = h.runInstaller(['install'], { STUB_AGY_INITIAL: 'disabled' });
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(h.readInvocations().map(c => c.argv), [
      ['--version'], ['plugin', 'list', '--json'], ['plugin', 'uninstall', 'native-gravity'],
      ['plugin', 'install', REPO_ROOT], ['plugin', 'list', '--json'],
    ]);
  } finally {
    h.cleanup();
  }
});

for (const [kind, env, status] of [
  ['nonzero', { STUB_AGY_LIST_EXIT: '7' }, 7],
  ['empty', { STUB_AGY_PREFLIGHT_OUT: '' }, 1],
  ['malformed record', { STUB_AGY_PREFLIGHT_OUT: '[{}]' }, 1],
  ['non-array', { STUB_AGY_PREFLIGHT_OUT: '{}' }, 1],
]) {
  test(`preflight list ${kind} stops before changing an installed plugin`, () => {
    const h = createHarness();
    try {
      const res = h.runInstaller([], { STUB_AGY_INITIAL: 'enabled', ...env });
      assert.equal(res.status, status, res.stderr);
      assert.deepEqual(h.readInvocations().map(c => c.argv), [['--version'], ['plugin', 'list', '--json']]);
    } finally {
      h.cleanup();
    }
  });
}

test('list verification success: parsed array with enabled native-gravity succeeds', () => {
  const h = createHarness();
  try {
    const mockList = [
      { name: 'other-plugin', enabled: true },
      { name: 'native-gravity', enabled: true, version: '1.1.0' },
    ];
    const res = h.runInstaller([], {
      STUB_AGY_LIST_OUT: JSON.stringify(mockList),
    });
    assert.equal(res.status, 0, `failed with stderr: ${res.stderr}`);
    h.assertNoLiveGeminiTouched();
  } finally {
    h.cleanup();
  }
});

test('list verification failure: missing native-gravity entry exits non-zero with clear message', () => {
  const h = createHarness();
  try {
    const mockList = [
      { name: 'other-plugin', enabled: true },
    ];
    const res = h.runInstaller([], {
      STUB_AGY_LIST_OUT: JSON.stringify(mockList),
    });
    assert.notEqual(res.status, 0);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /Plugin verification failed: 'native-gravity' not found in 'agy plugin list --json'\./);
    h.assertNoLiveGeminiTouched();
  } finally {
    h.cleanup();
  }
});

test('list verification failure: native-gravity entry with enabled false exits non-zero with clear message', () => {
  const h = createHarness();
  try {
    const mockList = [
      { name: 'native-gravity', enabled: false },
    ];
    const res = h.runInstaller([], {
      STUB_AGY_LIST_OUT: JSON.stringify(mockList),
    });
    assert.notEqual(res.status, 0);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /Plugin verification failed: 'native-gravity' is not enabled in 'agy plugin list --json'\./);
    h.assertNoLiveGeminiTouched();
  } finally {
    h.cleanup();
  }
});

test('list verification failure: non-array list output exits non-zero with clear message', () => {
  const h = createHarness();
  try {
    const res = h.runInstaller([], {
      STUB_AGY_LIST_OUT: JSON.stringify({ name: 'native-gravity', enabled: true }),
    });
    assert.notEqual(res.status, 0);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /Plugin verification failed: 'agy plugin list --json' did not return a JSON array\./);
    h.assertNoLiveGeminiTouched();
  } finally {
    h.cleanup();
  }
});

test('list verification failure: invalid JSON list output exits non-zero with clear message', () => {
  const h = createHarness();
  try {
    const res = h.runInstaller([], {
      STUB_AGY_LIST_OUT: 'INVALID_JSON_OUTPUT',
    });
    assert.notEqual(res.status, 0);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /Plugin verification failed: could not parse 'agy plugin list --json' output as JSON/);
    h.assertNoLiveGeminiTouched();
  } finally {
    h.cleanup();
  }
});

test('missing agy (ENOENT) exits 1 with documented message', () => {
  const h = createHarness();
  try {
    const res = h.runInstallerWithoutAgy([]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /Native Gravity requires Antigravity CLI \(`agy`\) on PATH\./);
    assert.match(res.stderr, /Install AGY first: https:\/\/antigravity\.google\/docs\/cli\/install\//);
  } finally {
    h.cleanup();
  }
});

test('agy below 1.3.0 exits 1 with upgrade message', () => {
  const h = createHarness();
  try {
    const res = h.runInstaller([], {
      STUB_AGY_VERSION: '1.2.9',
    });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /Native Gravity requires AGY >= 1\.3\.0 \(found 1\.2\.9\)\. Upgrade: https:\/\/antigravity\.google\/download/);
  } finally {
    h.cleanup();
  }
});

test('pre-release 1.3.0-pre rejected with exit 1', () => {
  const h = createHarness();
  try {
    const res = h.runInstaller([], {
      STUB_AGY_VERSION: '1.3.0-pre',
    });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /Native Gravity requires AGY >= 1\.3\.0 \(found 1\.3\.0-pre\)\. Upgrade: https:\/\/antigravity\.google\/download/);
  } finally {
    h.cleanup();
  }
});

test('unknown argument exits 2 with usage on stderr', () => {
  const h = createHarness();
  try {
    const res = h.runInstaller(['unknown-arg']);
    assert.equal(res.status, 2);
    assert.match(res.stderr, /Unknown argument: unknown-arg/);
    assert.match(res.stderr, /Usage:\s+native-gravity \[command\]/);
  } finally {
    h.cleanup();
  }
});

test('extra arguments exit 2 with usage on stderr', () => {
  const h = createHarness();
  try {
    const res = h.runInstaller(['install', 'extra']);
    assert.equal(res.status, 2);
    assert.match(res.stderr, /Unexpected arguments: install extra/);
    assert.match(res.stderr, /Usage:\s+native-gravity \[command\]/);
  } finally {
    h.cleanup();
  }
});

test('help flags (-h, --help, help) exit 0 with usage on stdout', () => {
  const h = createHarness();
  try {
    for (const flag of ['-h', '--help', 'help']) {
      const res = h.runInstaller([flag]);
      assert.equal(res.status, 0, `flag ${flag} returned ${res.status}`);
      assert.match(res.stdout, /Usage:\s+native-gravity \[command\]/);
    }
  } finally {
    h.cleanup();
  }
});

test('version flags (-v, --version, version) exit 0 with version on stdout', () => {
  const h = createHarness();
  try {
    for (const flag of ['-v', '--version', 'version']) {
      const res = h.runInstaller([flag]);
      assert.equal(res.status, 0, `flag ${flag} returned ${res.status}`);
      assert.match(res.stdout.trim(), /^\d+\.\d+\.\d+.*$/);
    }
  } finally {
    h.cleanup();
  }
});

test('uninstall failure is fatal and halts before install', () => {
  const h = createHarness();
  try {
    const res = h.runInstaller([], {
      STUB_AGY_INITIAL: 'enabled',
      STUB_AGY_UNINSTALL_EXIT: '3',
      STUB_AGY_UNINSTALL_ERR: 'permission denied',
    });
    assert.equal(res.status, 3);

    const calls = h.readInvocations();
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[0].argv, ['--version']);
    assert.deepEqual(calls[1].argv, ['plugin', 'list', '--json']);
    assert.deepEqual(calls[2].argv, ['plugin', 'uninstall', 'native-gravity']);
    // install and list verification must not be called
  } finally {
    h.cleanup();
  }
});

test('install failure is fatal and halts before verification', () => {
  const h = createHarness();
  try {
    const res = h.runInstaller([], {
      STUB_AGY_INSTALL_EXIT: '4',
      STUB_AGY_INSTALL_ERR: 'corrupt package',
    });
    assert.equal(res.status, 4);

    const calls = h.readInvocations();
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[0].argv, ['--version']);
    assert.deepEqual(calls[1].argv, ['plugin', 'list', '--json']);
    assert.deepEqual(calls[2].argv, ['plugin', 'install', REPO_ROOT]);
    // list verification must not be called
  } finally {
    h.cleanup();
  }
});

test('npm pack --dry-run exits 0 and tarball file list includes scripts/npm-install.mjs and plugin files', () => {
  const res = spawnSync('npm', ['pack', '--dry-run', '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr);

  let packData;
  try {
    packData = JSON.parse(res.stdout);
  } catch (err) {
    assert.fail(`Could not parse npm pack --dry-run --json output: ${err.message}`);
  }

  const pkgInfo = Array.isArray(packData) ? packData[0] : (packData['native-gravity'] || Object.values(packData)[0]);
  assert.ok(pkgInfo && Array.isArray(pkgInfo.files), 'npm pack JSON must contain files array');
  const filePaths = pkgInfo.files.map((f) => f.path);

  const requiredFiles = [
    'scripts/npm-install.mjs',
    'scripts/coverage.mjs',
    'plugin.json',
    'hooks.json',
    'hooks/shell-safety-guard.py',
    'hooks/telemetry-guard.py',
    'agents/bobcat.md',
    'src/core/ledger-kernel.mjs',
    'src/core/model-router.mjs',
    'src/runtime/steamroller-controller.mjs',
    'src/runtime/track-runner.mjs',
    'rules/harness.md',
    'rules/orchestration.md',
    'skills/ntg/SKILL.md',
    '.agents/skills/agent-lib-snaps/SKILL.md',
    'tools/ctx',
    'tools/git-snap',
    'tools/wf.py',
  ];

  for (const req of requiredFiles) {
    assert.ok(
      filePaths.includes(req),
      `tarball files list must include '${req}' (found: ${filePaths.filter((p) => p.includes(req)).join(', ') || 'none'})`
    );
  }
  assert.equal(filePaths.includes('scripts/excavator-agy.mjs'), false);
  assert.equal(filePaths.includes('agents/excavator.md'), false);
  assert.equal(filePaths.includes('hooks/budget-guard.py'), false);
});

test('integration: npm pack to tarball, npm install into temporary prefix, run installed native-gravity bin', () => {
  const integrationDir = mkdtempSync(join(tmpdir(), 'ntg-npm-integration-'));
  try {
    const packDir = join(integrationDir, 'pack');
    mkdirSync(packDir, { recursive: true });

    const packRes = spawnSync('npm', ['pack', '--pack-destination', packDir], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.equal(packRes.status, 0, `npm pack failed: ${packRes.stderr}`);

    const tarballs = readdirSync(packDir).filter((f) => f.endsWith('.tgz'));
    assert.ok(tarballs.length > 0, 'tarball should exist in pack destination');
    const tarballPath = join(packDir, tarballs[0]);

    const prefixDir = join(integrationDir, 'prefix');
    mkdirSync(prefixDir, { recursive: true });
    writeFileSync(
      join(prefixDir, 'package.json'),
      JSON.stringify({ name: 'consumer-test', version: '1.0.0' }),
      'utf8'
    );

    const installRes = spawnSync(
      'npm',
      ['install', '--no-audit', '--no-fund', '--ignore-scripts', tarballPath],
      {
        cwd: prefixDir,
        encoding: 'utf8',
      }
    );
    assert.equal(installRes.status, 0, `npm install into prefix failed: ${installRes.stderr}`);

    const binPath = join(prefixDir, 'node_modules', '.bin', 'native-gravity');
    assert.ok(existsSync(binPath), `bin symlink must exist at ${binPath}`);

    const stubBinDir = join(integrationDir, 'stub-bin');
    mkdirSync(stubBinDir, { recursive: true });
    const stubAgyPath = join(stubBinDir, 'agy');
    writeFileSync(stubAgyPath, createStubAgyScript(), 'utf8');
    chmodSync(stubAgyPath, 0o755);

    const integrationLog = join(integrationDir, 'integration-agy-calls.jsonl');
    const tempHome = join(integrationDir, 'temp-home');
    mkdirSync(tempHome, { recursive: true });

    const env = {
      ...process.env,
      PATH: `${stubBinDir}:${process.env.PATH}`,
      HOME: tempHome,
      STUB_AGY_LOG_FILE: integrationLog,
    };
    delete env.NTG_RUNNER_CHAIN;
    delete env.NTG_SUPERVISOR_LEDGER;
    delete env.NTG_SUPERVISOR_PID;

    const runRes = spawnSync(binPath, [], {
      cwd: prefixDir,
      env,
      encoding: 'utf8',
    });
    assert.equal(runRes.status, 0, `running bin failed: status=${runRes.status}\nstderr: ${runRes.stderr}\nstdout: ${runRes.stdout}`);

    // Verify stub agy invocations
    assert.ok(existsSync(integrationLog), 'integration log file must exist');
    const calls = readFileSync(integrationLog, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));

    assert.equal(calls.length, 4, 'expected 4 agy invocations: version, list, install, list');
    assert.deepEqual(calls[0].argv, ['--version']);
    assert.deepEqual(calls[1].argv, ['plugin', 'list', '--json']);

    assert.equal(calls[2].argv[0], 'plugin');
    assert.equal(calls[2].argv[1], 'install');
    const installedPkgRoot = calls[2].argv[2];
    assert.ok(
      existsSync(join(installedPkgRoot, 'plugin.json')),
      `installed packageRoot '${installedPkgRoot}' must contain plugin.json`
    );
    assert.ok(
      existsSync(join(installedPkgRoot, 'package.json')),
      `installed packageRoot '${installedPkgRoot}' must contain package.json`
    );
    assert.ok(
      installedPkgRoot.includes('node_modules'),
      `packageRoot '${installedPkgRoot}' must resolve inside node_modules`
    );

    assert.deepEqual(calls[3].argv, ['plugin', 'list', '--json']);

    for (const call of calls) {
      assert.equal(call.env_home, tempHome, 'call must use temp HOME');
      assert.notEqual(call.env_home, LIVE_HOME, 'call must never use live HOME');
      assert.notEqual(call.env_home, LIVE_GEMINI, 'call must never use live .gemini');
    }
  } finally {
    rmSync(integrationDir, { recursive: true, force: true });
  }
});

function createTempPackageCopy(parentDir) {
  const pkgRoot = join(parentDir, 'pkg');
  mkdirSync(join(pkgRoot, 'scripts'), { recursive: true });
  cpSync(join(REPO_ROOT, 'package.json'), join(pkgRoot, 'package.json'));
  cpSync(join(REPO_ROOT, 'plugin.json'), join(pkgRoot, 'plugin.json'));
  cpSync(INSTALLER_SCRIPT, join(pkgRoot, 'scripts', 'npm-install.mjs'));
  return pkgRoot;
}

test('postinstall in repo checkout outside node_modules exits 0 without invoking agy', () => {
  const h = createHarness();
  try {
    const res = h.runInstaller(['--postinstall'], {
      NTG_FORCE_POSTINSTALL: undefined,
      NTG_SKIP_POSTINSTALL: undefined,
    });
    assert.equal(res.status, 0, `failed with stderr: ${res.stderr}`);
    assert.equal(h.readInvocations().length, 0);
  } finally {
    h.cleanup();
  }
});

test('postinstall in installed context applies plugin, writes stamp, is idempotent, and trusts bun global manifest', () => {
  const h = createHarness();
  try {
    const tempPkg = createTempPackageCopy(h.tempDir);
    const bunGlobalDir = join(h.tempHome, '.bun', 'install', 'global');
    mkdirSync(bunGlobalDir, { recursive: true });
    const bunGlobalPkgPath = join(bunGlobalDir, 'package.json');
    writeFileSync(
      bunGlobalPkgPath,
      JSON.stringify({ dependencies: { 'native-gravity': '^2.0.0' } }, null, 2) + '\n',
      'utf8'
    );

    const env = {
      ...process.env,
      PATH: `${h.binDir}:${process.env.PATH}`,
      HOME: h.tempHome,
      STUB_AGY_LOG_FILE: h.logFile,
      NTG_FORCE_POSTINSTALL: '1',
    };
    delete env.NTG_RUNNER_CHAIN;
    delete env.NTG_SUPERVISOR_LEDGER;
    delete env.NTG_SUPERVISOR_PID;
    delete env.NTG_SKIP_POSTINSTALL;

    const first = spawnSync(process.execPath, [join(tempPkg, 'scripts', 'npm-install.mjs'), '--postinstall'], {
      cwd: tempPkg,
      env,
      encoding: 'utf8',
    });
    assert.equal(first.status, 0, `first postinstall failed: ${first.stderr}`);

    const callsAfterFirst = h.readInvocations();
    assert.equal(callsAfterFirst.length, 4);
    assert.deepEqual(callsAfterFirst[0].argv, ['--version']);
    assert.deepEqual(callsAfterFirst[1].argv, ['plugin', 'list', '--json']);
    assert.deepEqual(callsAfterFirst[2].argv, ['plugin', 'install', tempPkg]);
    assert.deepEqual(callsAfterFirst[3].argv, ['plugin', 'list', '--json']);

    const stampPath = join(tempPkg, '.ntg-postinstall-applied');
    assert.ok(existsSync(stampPath), 'stamp file must be written after postinstall');
    const pkg = JSON.parse(readFileSync(join(tempPkg, 'package.json'), 'utf8'));
    assert.equal(readFileSync(stampPath, 'utf8').trim(), pkg.version);

    const updatedBunPkg = JSON.parse(readFileSync(bunGlobalPkgPath, 'utf8'));
    assert.ok(Array.isArray(updatedBunPkg.trustedDependencies), 'trustedDependencies array must be added');
    assert.ok(updatedBunPkg.trustedDependencies.includes('native-gravity'));
    assert.ok(updatedBunPkg.trustedDependencies.includes('@sleeg/ntg'));

    const second = spawnSync(process.execPath, [join(tempPkg, 'scripts', 'npm-install.mjs'), '--postinstall'], {
      cwd: tempPkg,
      env,
      encoding: 'utf8',
    });
    assert.equal(second.status, 0, `second postinstall failed: ${second.stderr}`);
    assert.equal(h.readInvocations().length, 4, 'second postinstall must be idempotent when stamp matches');

    h.assertNoLiveGeminiTouched();
  } finally {
    h.cleanup();
  }
});

test('installer version probe makes one bounded attempt even if agy does not respond', t => {
  const h = createHarness();
  t.after(h.cleanup);
  writeFileSync(join(h.binDir, 'agy'),
    '#!/bin/sh\necho "$*" >> "$HOME/probes"\nexec /bin/sleep 12\n');
  const res = h.runInstaller(['install'], {}, { timeout: 9000, killSignal: 'SIGKILL' });
  assert.equal(res.status, 1, String(res.error ?? res.stderr));
  assert.match(res.stderr, /Could not execute `agy --version`/);
  assert.equal(readFileSync(join(h.tempHome, 'probes'), 'utf8'), '--version\n');
});

test('installed begin registers and verifies the plugin using the same successful version probe', t => {
  const h = createHarness();
  t.after(h.cleanup);
  const root = join(h.tempDir, 'node_modules/native-gravity');
  for (const part of ['scripts', 'src', 'package.json', 'plugin.json']) {
    cpSync(join(REPO_ROOT, part), join(root, part), { recursive: true });
  }
  const cwd = join(h.tempDir, 'workspace');
  mkdirSync(cwd);
  const env = { HOME: h.tempHome, PATH: h.binDir, STUB_AGY_LOG_FILE: h.logFile };
  writeFileSync(join(cwd, 'plan.json'), JSON.stringify({ goal: 'Deliver', milestones: [
    { id: 'm1', objective: 'Add health', bounded_scope: ['health.js'], acceptance_criteria: ['works'] },
  ] }));
  const run = (...args) => {
    const res = spawnSync(process.execPath, [join(root, 'scripts/ntg-command.mjs'), ...args],
      { cwd, env, encoding: 'utf8', timeout: 9000 });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  };
  run('init', '--plan', 'plan.json');
  assert.equal(h.readInvocations().length, 0);
  assert.equal(run('begin').state.direct_sessions.at(-1).agy_cli_available, true);
  run('status');
  assert.deepEqual(h.readInvocations().map(call => call.argv), [
    ['--version'], ['plugin', 'list', '--json'], ['plugin', 'install', root], ['plugin', 'list', '--json'],
  ]);
  assert.ok(existsSync(join(root, '.ntg-postinstall-applied')));
});

test('postinstall when agy is missing on PATH exits 0 with a warning on stderr', () => {
  const h = createHarness();
  try {
    const tempPkg = createTempPackageCopy(h.tempDir);
    const env = {
      ...process.env,
      PATH: h.emptyBinDir,
      HOME: h.tempHome,
      STUB_AGY_LOG_FILE: h.logFile,
      NTG_FORCE_POSTINSTALL: '1',
    };
    delete env.NTG_RUNNER_CHAIN;
    delete env.NTG_SUPERVISOR_LEDGER;
    delete env.NTG_SUPERVISOR_PID;
    delete env.NTG_SKIP_POSTINSTALL;

    const res = spawnSync(process.execPath, [join(tempPkg, 'scripts', 'npm-install.mjs'), '--postinstall'], {
      cwd: tempPkg,
      env,
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, `expected exit 0 when agy missing in postinstall, got ${res.status}`);
    assert.match(res.stderr, /Antigravity CLI \(`agy` >= 1\.3\.0\) not available on PATH during postinstall/);
    assert.equal(existsSync(join(tempPkg, '.ntg-postinstall-applied')), false);
  } finally {
    h.cleanup();
  }
});

test('integration: npm install without --ignore-scripts automatically runs postinstall and applies agy plugin', () => {
  const integrationDir = mkdtempSync(join(tmpdir(), 'ntg-npm-postinstall-int-'));
  try {
    const packDir = join(integrationDir, 'pack');
    mkdirSync(packDir, { recursive: true });

    const packRes = spawnSync('npm', ['pack', '--pack-destination', packDir], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.equal(packRes.status, 0, `npm pack failed: ${packRes.stderr}`);

    const tarballs = readdirSync(packDir).filter((f) => f.endsWith('.tgz'));
    assert.ok(tarballs.length > 0, 'tarball should exist in pack destination');
    const tarballPath = join(packDir, tarballs[0]);

    const prefixDir = join(integrationDir, 'prefix');
    mkdirSync(prefixDir, { recursive: true });
    writeFileSync(
      join(prefixDir, 'package.json'),
      JSON.stringify({
        name: 'consumer-postinstall-test',
        version: '1.0.0',
        allowScripts: {
          [`file:${tarballPath}`]: true,
          'native-gravity': true,
        },
      }),
      'utf8'
    );

    const stubBinDir = join(integrationDir, 'stub-bin');
    mkdirSync(stubBinDir, { recursive: true });
    const stubAgyPath = join(stubBinDir, 'agy');
    writeFileSync(stubAgyPath, createStubAgyScript(), 'utf8');
    chmodSync(stubAgyPath, 0o755);

    const integrationLog = join(integrationDir, 'postinstall-agy-calls.jsonl');
    const tempHome = join(integrationDir, 'temp-home');
    mkdirSync(tempHome, { recursive: true });

    const env = {
      ...process.env,
      PATH: `${stubBinDir}:${process.env.PATH}`,
      HOME: tempHome,
      STUB_AGY_LOG_FILE: integrationLog,
    };
    delete env.NTG_RUNNER_CHAIN;
    delete env.NTG_SUPERVISOR_LEDGER;
    delete env.NTG_SUPERVISOR_PID;
    delete env.NTG_SKIP_POSTINSTALL;

    const installRes = spawnSync(
      'npm',
      ['install', '--no-audit', '--no-fund', tarballPath],
      {
        cwd: prefixDir,
        env,
        encoding: 'utf8',
      }
    );
    assert.equal(
      installRes.status,
      0,
      `npm install without --ignore-scripts failed: status=${installRes.status}\nstderr: ${installRes.stderr}\nstdout: ${installRes.stdout}`
    );

    const ntgBinPath = join(prefixDir, 'node_modules', '.bin', 'ntg');
    const nativeGravityBinPath = join(prefixDir, 'node_modules', '.bin', 'native-gravity');
    assert.ok(existsSync(ntgBinPath), `ntg bin symlink must exist at ${ntgBinPath}`);
    assert.ok(existsSync(nativeGravityBinPath), `native-gravity bin symlink must exist at ${nativeGravityBinPath}`);

    assert.ok(existsSync(integrationLog), 'postinstall must invoke stub agy automatically');
    const calls = readFileSync(integrationLog, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));

    assert.equal(calls.length, 4, `expected 4 stub agy calls from postinstall, got ${calls.length}`);
    assert.deepEqual(calls[0].argv, ['--version']);
    assert.deepEqual(calls[1].argv, ['plugin', 'list', '--json']);
    assert.equal(calls[2].argv[0], 'plugin');
    assert.equal(calls[2].argv[1], 'install');
    const installedPkgRoot = calls[2].argv[2];
    assert.ok(installedPkgRoot.includes('node_modules'), `expected node_modules path, got ${installedPkgRoot}`);
    assert.ok(existsSync(join(installedPkgRoot, 'plugin.json')));
    assert.ok(existsSync(join(installedPkgRoot, '.ntg-postinstall-applied')));
    assert.deepEqual(calls[3].argv, ['plugin', 'list', '--json']);

    for (const call of calls) {
      assert.equal(call.env_home, tempHome, 'call must use temp HOME');
      assert.notEqual(call.env_home, LIVE_HOME, 'call must never use live HOME');
      assert.notEqual(call.env_home, LIVE_GEMINI, 'call must never use live .gemini');
    }
  } finally {
    rmSync(integrationDir, { recursive: true, force: true });
  }
});

test('integration: bun add -g --trust automatically runs postinstall and applies agy plugin', (t) => {
  const bunCheck = spawnSync('bun', ['--version'], { encoding: 'utf8' });
  if (bunCheck.error || bunCheck.status !== 0) {
    t.skip('bun is not installed on PATH');
    return;
  }

  const integrationDir = mkdtempSync(join(tmpdir(), 'ntg-bun-postinstall-int-'));
  try {
    const packDir = join(integrationDir, 'pack');
    mkdirSync(packDir, { recursive: true });

    const packRes = spawnSync('npm', ['pack', '--pack-destination', packDir], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.equal(packRes.status, 0, `npm pack failed: ${packRes.stderr}`);

    const tarballs = readdirSync(packDir).filter((f) => f.endsWith('.tgz'));
    assert.ok(tarballs.length > 0, 'tarball should exist in pack destination');
    const tarballPath = join(packDir, tarballs[0]);

    const bunInstallDir = join(integrationDir, 'bun-install');
    const tempHome = join(integrationDir, 'temp-home');
    const stubBinDir = join(integrationDir, 'stub-bin');
    mkdirSync(bunInstallDir, { recursive: true });
    mkdirSync(tempHome, { recursive: true });
    mkdirSync(stubBinDir, { recursive: true });

    const stubAgyPath = join(stubBinDir, 'agy');
    writeFileSync(stubAgyPath, createStubAgyScript(), 'utf8');
    chmodSync(stubAgyPath, 0o755);

    const integrationLog = join(integrationDir, 'bun-postinstall-agy-calls.jsonl');
    const env = {
      ...process.env,
      BUN_INSTALL: bunInstallDir,
      HOME: tempHome,
      PATH: `${stubBinDir}:${process.env.PATH}`,
      STUB_AGY_LOG_FILE: integrationLog,
    };
    delete env.NTG_RUNNER_CHAIN;
    delete env.NTG_SUPERVISOR_LEDGER;
    delete env.NTG_SUPERVISOR_PID;
    delete env.NTG_SKIP_POSTINSTALL;

    const addRes = spawnSync('bun', ['add', '-g', '--trust', tarballPath], {
      cwd: integrationDir,
      env,
      encoding: 'utf8',
    });
    assert.equal(
      addRes.status,
      0,
      `bun add -g --trust failed: status=${addRes.status}\nstderr: ${addRes.stderr}\nstdout: ${addRes.stdout}`
    );

    assert.ok(existsSync(join(bunInstallDir, 'bin', 'ntg')), 'ntg bin must exist in BUN_INSTALL/bin');
    assert.ok(existsSync(join(bunInstallDir, 'bin', 'native-gravity')), 'native-gravity bin must exist in BUN_INSTALL/bin');

    assert.ok(existsSync(integrationLog), 'bun postinstall must invoke stub agy automatically');
    const calls = readFileSync(integrationLog, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));

    assert.equal(calls.length, 4, `expected 4 stub agy calls from bun postinstall, got ${calls.length}`);
    assert.deepEqual(calls[0].argv, ['--version']);
    assert.deepEqual(calls[1].argv, ['plugin', 'list', '--json']);
    assert.equal(calls[2].argv[0], 'plugin');
    assert.equal(calls[2].argv[1], 'install');
    const installedPkgRoot = calls[2].argv[2];
    assert.ok(existsSync(join(installedPkgRoot, 'plugin.json')));
    assert.ok(existsSync(join(installedPkgRoot, '.ntg-postinstall-applied')));
    assert.deepEqual(calls[3].argv, ['plugin', 'list', '--json']);

    for (const call of calls) {
      assert.equal(call.env_home, tempHome, 'call must use temp HOME');
      assert.notEqual(call.env_home, LIVE_HOME, 'call must never use live HOME');
      assert.notEqual(call.env_home, LIVE_GEMINI, 'call must never use live .gemini');
    }

    const bunGlobalPkgPath = join(bunInstallDir, 'install', 'global', 'package.json');
    assert.ok(existsSync(bunGlobalPkgPath), 'bun global package.json must exist');
    const bunGlobalPkg = JSON.parse(readFileSync(bunGlobalPkgPath, 'utf8'));
    assert.ok(Array.isArray(bunGlobalPkg.trustedDependencies));
    assert.ok(bunGlobalPkg.trustedDependencies.includes('native-gravity'));
  } finally {
    rmSync(integrationDir, { recursive: true, force: true });
  }
});
