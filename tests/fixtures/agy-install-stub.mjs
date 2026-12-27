// Each harness supplies a private log path shared by successive AGY processes.
export function createStubAgyScript() {
  return `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
const env = process.env;
const argv = process.argv.slice(2);
const log = env.STUB_AGY_LOG_FILE;
if (!log) throw new Error('Missing isolated AGY log');
appendFileSync(log, JSON.stringify({ argv, env_home: env.HOME, timestamp: Date.now() }) + '\\n');
const state = log + '.state';
const installed = existsSync(state) ? readFileSync(state, 'utf8') : (env.STUB_AGY_INITIAL || 'missing');
const action = argv[0] === '--version' ? 'version' : argv[0] === 'plugin' ? argv[1] : '';
const key = 'STUB_AGY_' + action.toUpperCase();
if (action === 'uninstall' && installed === 'missing') {
  console.error('Error: error uninstalling plugin: plugin "native-gravity" is not installed');
  process.exit(1);
}
if (Number(env[key + '_EXIT'])) {
  console.error(env[key + '_ERR'] || action + ' failed');
  process.exit(Number(env[key + '_EXIT']));
}
switch (action) {
  case 'version': console.log(env.STUB_AGY_VERSION || '1.3.0'); break;
  case 'list':
    console.log((existsSync(state) ? env.STUB_AGY_LIST_OUT : env.STUB_AGY_PREFLIGHT_OUT) ?? JSON.stringify(installed === 'missing' ? [] :
      [{ name: 'native-gravity', enabled: installed === 'enabled' }]));
    break;
  case 'uninstall':
    writeFileSync(state, 'missing');
    console.log(env.STUB_AGY_UNINSTALL_OUT || 'Uninstalled native-gravity');
    break;
  case 'install':
    if (installed !== 'missing') throw new Error('Existing plugin was not removed');
    writeFileSync(state, 'enabled');
    console.log(env.STUB_AGY_INSTALL_OUT || 'Installed plugin');
    break;
  default: throw new Error('Unknown stub agy command: ' + argv.join(' '));
}
`;
}
