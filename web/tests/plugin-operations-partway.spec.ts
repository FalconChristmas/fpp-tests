import { test, expect } from './fixtures';
import { container } from './container';
import {
  CONFIG, PLUGINS, PluginRepo, clonePlugin, exists, historyOf, installPlugin, installPluginStreamed, readFile, sh, uninstallPlugin, writeFile,
} from './plugin-backfill';
import { privacyRecord, restoreState, saveState } from './plugin-repo';
import { aptChanges, fakeAptState, installFakeApt, removeFakeApt } from './fake-apt';
import { ListedPlugins } from './listed-plugins';
import { snapshotSettings, setSettingInFile } from './settings-file';
import { blockA, blockB } from './plugin-page-flow';

// Plugin installs, updates and uninstalls that stop partway or are refused:
// what the player answers, and what is on it afterwards (the plugin's
// directory, its packages, its privacy record and its history).

test.skip(!container, 'installs plugins inside the run-web.sh container');
test.describe.configure({ timeout: 240_000 });

const USERPACKAGES = `${CONFIG}/userpackages.json`;
const PRIVACY = `${CONFIG}/pluginPrivacyAccepted.json`;

const repos: PluginRepo[] = [];
function newRepo(name: string): PluginRepo {
  const r = new PluginRepo(name);
  repos.push(r);
  return r;
}

let restoreSettings: () => void;
test.beforeEach(() => {
  saveState();
  restoreSettings = snapshotSettings();
});
test.afterEach(() => {
  const names = repos.map((r) => r.name);
  for (const r of repos.splice(0)) r.remove();
  restoreState(names);
  restoreSettings();
});

// The packages FPP holds for $plugin.
function claimed(plugin: string): string[] {
  const all = exists(USERPACKAGES) ? JSON.parse(readFile(USERPACKAGES)) : [];
  return all.filter((c: any) => c.requestedBy?.includes(plugin)).map((c: any) => c.package);
}

async function streamed(r: Promise<any>): Promise<string> {
  return (await r).text();
}

test('an uninstall that cannot delete the plugin says so and leaves it its packages and its privacy record', async ({ request }) => {
  // A plugin directory that will not go: "rm" here is ahead of the real one
  // on sudo's path and fails for this directory alone, as it does on a
  // card gone read-only.
  const repo = newRepo('fpp-tests-part-stuck');
  installFakeApt({ available: ['fpp-tests-pkg-ok'] });
  try {
    const info = { privacy: blockA, dependencies: { packages: ['fpp-tests-pkg-ok'] } };
    repo.init(info);
    expect((await installPlugin(request, repo.info({ ...info, privacyAccepted: blockA }))).Status).toBe('OK');
    expect(claimed(repo.name)).toEqual(['fpp-tests-pkg-ok']);

    writeFile('/usr/local/bin/rm', `#!/bin/sh
if [ "$*" = "-rf -- ${repo.name}" ]; then
  echo "rm: cannot remove '${repo.name}': Read-only file system" >&2
  exit 1
fi
exec /bin/rm "$@"
`, '755');
    const stuck = await uninstallPlugin(request, repo.name);
    expect(stuck).toMatchObject({ Status: 'Error', Message: `Failed to properly uninstall plugin (${repo.name})` });
    expect(repo.installed(), 'the control: it is still there').toBe(true);
    expect(claimed(repo.name), 'a plugin still installed lost its claim on its package').toEqual(['fpp-tests-pkg-ok']);
    expect(Object.keys(fakeAptState().installed)).toContain('fpp-tests-pkg-ok');
    expect(aptChanges().filter((c) => c.includes(' remove '))).toEqual([]);
    expect(privacyRecord(repo.name)).not.toHaveProperty('uninstalledAt');
    expect(historyOf(repo.name).pop()).toMatchObject({ action: 'uninstall', scriptFailed: true });
    expect(await (await request.get('/api/plugin')).json()).toContain(repo.name);

    // The control: once the directory can go, so does everything else.
    sh('/bin/rm -f /usr/local/bin/rm');
    const done = await uninstallPlugin(request, repo.name);
    expect(done.Status, JSON.stringify(done)).toBe('OK');
    expect(exists(repo.dir)).toBe(false);
    expect(claimed(repo.name)).toEqual([]);
    expect(aptChanges()).toContain('apt-get remove -y fpp-tests-pkg-ok');
    expect(privacyRecord(repo.name)).toHaveProperty('uninstalledAt');
  } finally {
    sh('/bin/rm -f /usr/local/bin/rm');
    removeFakeApt();
    sh(`rm -f ${USERPACKAGES}`);
  }
});
