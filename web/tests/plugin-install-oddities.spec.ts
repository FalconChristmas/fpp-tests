import { test, expect } from './fixtures';
import { container } from './container';
import {
  CONFIG, PLUGINS, PluginRepo, exists, historyOf, installPlugin, installPluginStreamed, readFile, sh, uninstallPlugin, writeFile,
} from './plugin-backfill';
import { privacyRecord, restoreState, saveState } from './plugin-repo';
import { installFakeApt, removeFakeApt } from './fake-apt';
import { blockA, blockB } from './plugin-page-flow';
import { snapshotSettings } from './settings-file';
import { php } from './privacy-helpers';

// Plugin installs and updates that take a less usual way: an install that
// fails after the plugin's alias was made, Python packages, an upgrade
// script that changes the disclosure or the plugin's library, and a history
// file that cannot be written.

test.skip(!container, 'installs plugins inside the run-web.sh container');
test.describe.configure({ timeout: 240_000 });

const HISTORY = `${CONFIG}/pluginHistory.jsonl`;
const repos: PluginRepo[] = [];
const newRepo = (name: string) => { const r = new PluginRepo(name); repos.push(r); return r; };
let restoreSettings: () => void;
test.beforeEach(() => { saveState(); restoreSettings = snapshotSettings(); });
test.afterEach(() => {
  const names = repos.map((r) => r.name);
  for (const r of repos.splice(0)) r.remove();
  restoreState(names);
  restoreSettings();
});
const upgrade = async (request: any, name: string, body: unknown = {}) =>
  (await request.post(`/api/plugin/${name}/upgrade`, { data: JSON.stringify(body), timeout: 120_000 })).json();

test('an install that fails for a dependency takes the alias it made with it, and no other file', async ({ request }) => {
  const repo = newRepo('fpp-tests-odd-link');
  const alias = `${PLUGINS}/fpp-tests-odd-alias`;
  const info = repo.info({ linkName: 'fpp-tests-odd-alias', dependencies: { packages: ['fpp-tests-pkg-missing'] } });
  repo.init();
  repo.commit('no info of its own', { 'pluginInfo.json': null, README: 'x\n' });
  writeFile('/opt/fpp/www/fpp-tests-oddinfo.json', JSON.stringify(info));
  installFakeApt({ available: ['fpp-tests-pkg-ok'] });
  const attempt = async () => {
    const out = await installPluginStreamed(request, { ...info, infoURL: 'http://127.0.0.1/fpp-tests-oddinfo.json' });
    expect(out, 'the control: it failed after the clone').toContain(`Removing the partial install of '${repo.name}'.`);
    expect(exists(repo.dir)).toBe(false);
  };
  try {
    await attempt();
    expect(sh(`ls -la ${PLUGINS}`), 'an alias to nothing was left').not.toContain('fpp-tests-odd-alias');
    // One of that name which is not this plugin's stays.
    sh(`ln -s /tmp ${alias}`);
    await attempt();
    expect(sh(`readlink ${alias}`).trim()).toBe('/tmp');
  } finally {
    removeFakeApt();
    sh(`rm -f ${alias} /opt/fpp/www/fpp-tests-oddinfo.json`);
  }
});
