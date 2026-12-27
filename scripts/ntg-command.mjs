#!/usr/bin/env node
/**
 * ntg-command.mjs — Packaged helper / CLI entry point for native-gravity runner.
 *
 * Resolves ntg-vnext.mjs and dag-view.mjs relative to its own installation
 * directory and invokes ntg-vnext commands (init, status, run, resume),
 * dag-view (graph), or prints the installed version (version) with argv
 * arrays using child_process spawnSync (no shell concatenation). Default
 * ledger is .ntg/ledger.json if --ledger is omitted. Never writes ledger
 * contents directly.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { launchGraphPane } from './graph-pane.mjs';
import { ensureInstalledPluginApplied } from './npm-install.mjs';
import {
  VALID_PROVIDERS,
  normalizeProvider,
  redactStudioKey,
} from '../src/core/model-router.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_VNEXT_SCRIPT = resolve(__dirname, 'ntg-vnext.mjs');
export const DEFAULT_DAG_SCRIPT = resolve(__dirname, 'dag-view.mjs');
export const DEFAULT_LEDGER = '.ntg/ledger.json';
export const DEFAULT_PACKAGE_JSON = resolve(__dirname, '..', 'package.json');

export function resolveVnextScript() {
  return process.env.NTG_VNEXT_SCRIPT || DEFAULT_VNEXT_SCRIPT;
}

export function resolveDagScript() {
  return process.env.NTG_DAG_SCRIPT || DEFAULT_DAG_SCRIPT;
}

const USAGE = `Usage: ntg-command <init|begin|assist|submit|finish-halo|status|run|resume|review|recover|graph|version> [options]

Commands:
  init    --plan <path> [--ledger <path>]   Initialize ledger and plan
  begin   [--milestone <id>] [--escalate]   Record a baseline before editing directly
  assist --role <bobcat|piledriver> --task <text>  Start an assistant request
  assist --role <bobcat|piledriver> --request-id <id> --conversation-id <child-id>  Finish the request
  submit  --packet <path|-> [--milestone <id>]  Check direct work and request review
  finish-halo --review-id <id> --conversation-id <child-id>  Verify the Halo child's review
  recover --evidence <text>                 Close observed interruption without undoing edits
  status  [--ledger <path>]                 Display ledger status
  run     [--ledger <path>] [options]       Run runner milestones
  resume  [--ledger <path>] [options]       Check status and resume execution
  review  [--ledger <path>] [--milestone <id>]  Gate-only Zen retry of the last candidate
  graph   [--ledger <path>] [--watch] [--once] [--pane] Display milestone dependency DAG
  version                                   Show native-gravity version

Options:
  --ledger <path>   Ledger path (default: .ntg/ledger.json)
  --plan <path>     Plan file path (required for init)
  --track <L|S|M>   Explicit NTG 2.0 track hint (L, S, or M)
  --provider <agy|google-ai-studio|auto>
                    Execution provider (default: agy; also respects NTG_PROVIDER)
  --piledriver <auto|always|never>
                    Initial Piledriver planning mode (default: auto)
  --planning-decision <PROCEED|REPLAN_REQUIRED|REJECT>
                    Bounded Steamroller decision on initial Piledriver advisory
  --planning-decision-digest <sha256:...>
                    Advisory digest binding the Steamroller decision
  --planning-decision-note <text>
                    Optional rationale for Steamroller's advisory decision
  --watch           Watch mode for graph (redraws on ledger change)
  --once            Print graph once without opening a side pane or terminal
  --pane            Open the side pane even when stdout is not a terminal
  --help, -h        Show this help message
`;

function executeVnext(vnextScript, args, spawn, options, spawnEnv, errStream) {
  const stdio = options.stdio || 'inherit';
  const res = spawn(process.execPath, [vnextScript, ...args], {
    stdio,
    // AGY gives the skill a PTY, not an owner who can consent to reporting.
    // Keep stdin available for --packet -; suppress only the issue question.
    env: { ...spawnEnv, NTG_NO_REPORT_PROMPT: '1' },
  });
  if (res.error) {
    if (errStream && typeof errStream.write === 'function') {
      errStream.write(`Error: ${res.error.message}\n`);
    }
    return 1;
  }
  return res.status ?? (res.error || res.signal ? 1 : 0);
}

/**
 * Executes an ntg runner command with argument forwarding.
 *
 * @param {string[]} argv CLI arguments after script name
 * @param {object} [options]
 * @param {string} [options.vnextScript] Override vnext script path
 * @param {string} [options.dagScript] Override dag script path
 * @param {Function} [options.spawnSync] Custom spawn function
 * @param {object} [options.env] Environment variables override
 * @param {string|Array} [options.stdio] Stdio mode ('inherit', 'pipe', 'ignore')
 * @param {object} [options.stderr] Stream for error output
 * @param {object} [options.stdout] Stream for standard output
 * @param {string} [options.packageJsonPath] Override package.json path
 * @returns {number} Exit code (0 on success, nonzero on failure)
 */
export function runNtgCommand(argv = [], options = {}) {
  const errStream =
    options.stderr ||
    (options.stdio === 'ignore' || options.stdio === 'pipe'
      ? { write() {} }
      : process.stderr);
  const outStream =
    options.stdout ||
    (options.stdio === 'ignore' || options.stdio === 'pipe'
      ? { write() {} }
      : process.stdout);

  if (argv.length === 0) {
    errStream.write(USAGE);
    return 1;
  }

  const [command, ...rest] = argv;

  if (command === '--help' || command === '-h' || command === 'help') {
    outStream.write(USAGE);
    return 0;
  }

  if (!['init', 'begin', 'assist', 'submit', 'finish-halo', 'status', 'run', 'resume', 'review', 'recover', 'graph', 'version'].includes(command)) {
    errStream.write(`Unknown command: ${command}\n\n${USAGE}`);
    return 1;
  }

  if (command === 'version') {
    const pkgPath = options.packageJsonPath || DEFAULT_PACKAGE_JSON;
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
      outStream.write(`${pkg.version}\n`);
      return 0;
    } catch (err) {
      errStream.write(`Error reading package version: ${err.message}\n`);
      return 1;
    }
  }

  const vnextScript = options.vnextScript || resolveVnextScript();
  const dagScript = options.dagScript || resolveDagScript();
  const spawn = options.spawnSync || spawnSync;
  const spawnEnv = options.env ? { ...process.env, ...options.env } : process.env;

  let ledger = DEFAULT_LEDGER;
  let plan = null;
  let provider = null;
  const passthrough = [];

  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--ledger') {
      if (i + 1 >= rest.length) {
        errStream.write('Error: --ledger requires a path argument\n');
        return 1;
      }
      ledger = rest[i + 1];
      i += 1;
    } else if (arg === '--plan') {
      if (i + 1 >= rest.length) {
        errStream.write('Error: --plan requires a path argument\n');
        return 1;
      }
      plan = rest[i + 1];
      i += 1;
    } else if (arg === '--provider') {
      if (i + 1 >= rest.length) {
        errStream.write(`Error: --provider requires a value (${VALID_PROVIDERS.join(', ')})\n`);
        return 1;
      }
      try {
        provider = normalizeProvider(rest[i + 1], { required: true, env: spawnEnv });
      } catch (err) {
        errStream.write(`Error: ${redactStudioKey(err.message, { env: spawnEnv })}\n`);
        return 1;
      }
      i += 1;
    } else if (arg.startsWith('--provider=')) {
      const rawProvider = arg.slice('--provider='.length);
      try {
        provider = normalizeProvider(rawProvider, { required: true, env: spawnEnv });
      } catch (err) {
        errStream.write(`Error: ${redactStudioKey(err.message, { env: spawnEnv })}\n`);
        return 1;
      }
    } else {
      passthrough.push(arg);
    }
  }

  const providerArgs = provider !== null ? ['--provider', provider] : [];
  // `run`/`resume` accept --plan; preserve it exactly (including an
  // explicitly blank value) so ntg-vnext can distinguish it from omission.
  const planArgs = plan !== null ? ['--plan', plan] : [];

  if (command === 'init') {
    if (!plan) {
      errStream.write('Error: init requires --plan <path>\n');
      return 1;
    }
    return executeVnext(
      vnextScript,
      ['init', '--ledger', ledger, '--plan', plan, ...providerArgs, ...passthrough],
      spawn,
      options,
      spawnEnv,
      errStream
    );
  }

  if (command === 'status') {
    return executeVnext(
      vnextScript,
      ['status', '--ledger', ledger, ...providerArgs, ...passthrough],
      spawn,
      options,
      spawnEnv,
      errStream
    );
  }

  if (['begin', 'assist', 'submit', 'finish-halo', 'review', 'recover'].includes(command)) {
    if (plan) {
      errStream.write('Error: --plan is only valid for initialization or run\n');
      return 1;
    }
    return executeVnext(
      vnextScript,
      [command, '--ledger', ledger, ...providerArgs, ...passthrough],
      spawn,
      options,
      spawnEnv,
      errStream
    );
  }

  if (command === 'run') {
    const runEnv =
      spawnEnv && 'NTG_REQUIRE_PLANNING_DECISION' in spawnEnv
        ? spawnEnv
        : { ...spawnEnv, NTG_REQUIRE_PLANNING_DECISION: '1' };
    return executeVnext(
      vnextScript,
      ['run', '--ledger', ledger, ...providerArgs, ...planArgs, ...passthrough],
      spawn,
      options,
      runEnv,
      errStream
    );
  }

  if (command === 'resume') {
    const statusCode = executeVnext(
      vnextScript,
      ['status', '--ledger', ledger],
      spawn,
      options,
      spawnEnv,
      errStream
    );
    if (statusCode !== 0) {
      return statusCode;
    }
    const runRest = passthrough.filter((arg) => arg !== '--all');
    const resumeEnv =
      spawnEnv && 'NTG_REQUIRE_PLANNING_DECISION' in spawnEnv
        ? spawnEnv
        : { ...spawnEnv, NTG_REQUIRE_PLANNING_DECISION: '1' };
    return executeVnext(
      vnextScript,
      ['run', '--ledger', ledger, '--all', ...providerArgs, ...planArgs, ...runRest],
      spawn,
      options,
      resumeEnv,
      errStream
    );
  }

  if (command === 'graph') {
    const isTTY =
      options.isTTY !== undefined
        ? Boolean(options.isTTY)
        : Boolean(options.stdout?.isTTY ?? process.stdout.isTTY);
    const isOnce = passthrough.includes('--once');
    // --pane forces the side pane when stdout is not a TTY (AGY run_command).
    const forcePane = passthrough.includes('--pane');
    const filteredPassthrough = passthrough.filter((arg) => arg !== '--once' && arg !== '--pane');

    // Non-TTY (unless --pane) or --once prints once as today without opening a pane
    if ((!isTTY && !forcePane) || isOnce) {
      return executeVnext(
        dagScript,
        ['--ledger', ledger, ...filteredPassthrough],
        spawn,
        options,
        spawnEnv,
        errStream
      );
    }

    const cwd = options.cwd || process.cwd();
    const launchResult = launchGraphPane({
      ledger: resolve(cwd, ledger),
      dagCommand: options.dagCommand || process.execPath,
      dagArgs: options.dagCommand ? [] : [dagScript],
      cwd,
      env: options.env !== undefined ? options.env : spawnEnv,
      platform: options.platform || process.platform,
      launcher: options.launcher,
      commandExists: options.commandExists,
      readProcVersion: options.readProcVersion,
      hasHerdrSession: options.hasHerdrSession,
      spawnSync: options.spawnSync || spawn,
      isTTY,
    });

    if (launchResult.ok) {
      return 0;
    }

    // Fallback when none works: print graph once as today + print hint
    const code = executeVnext(
      dagScript,
      ['--ledger', ledger, ...filteredPassthrough],
      spawn,
      options,
      spawnEnv,
      errStream
    );
    outStream.write(`\nHint: live view: ntg-dag --watch --ledger ${ledger}\n`);
    return code;
  }

  return 1;
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    const scriptPath = fileURLToPath(import.meta.url);
    return (
      resolve(process.argv[1]) === resolve(scriptPath) ||
      (existsSync(process.argv[1]) &&
        existsSync(scriptPath) &&
        realpathSync(process.argv[1]) === realpathSync(scriptPath))
    );
  } catch {
    return false;
  }
}

if (isMainModule()) {
  ensureInstalledPluginApplied();
  const code = runNtgCommand(process.argv.slice(2));
  process.exit(code);
}
