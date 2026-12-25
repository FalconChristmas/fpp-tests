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

test('an update git cannot apply leaves the plugin at its version, and does not run its upgrade script', async ({ request }) => {
  // What a power cut in the middle of an earlier update leaves in the clone:
  // git's lock on it.  The fetch works, the merge and the reset do not.
  const repo = newRepo('fpp-tests-part-gitlock');
  const ran = '/tmp/fpp-tests-part-upgraded';
  const v1 = repo.init();
  sh(`rm -f ${ran}`);
  expect((await installPlugin(request, repo.info())).Status).toBe('OK');
  const v2 = repo.commit('v2', { 'v.txt': '2\n', 'scripts/fpp_upgrade.sh': `#!/bin/sh\ntouch ${ran}\n` });
  try {
    sh(`touch ${repo.dir}/.git/index.lock`);
    const failed = await (await request.post(`/api/plugin/${repo.name}/upgrade`, { timeout: 120_000 })).json();
    expect(failed).toMatchObject({
      Status: 'Error', Message: `Could not update plugin ${repo.name} from its repository; see logs/fpp_plugin_manager.log`,
    });
    expect(repo.installedHead()).toBe(v1);
    expect(exists(ran), 'the upgrade script of a version that did not land ran').toBe(false);
    expect(historyOf(repo.name).map((e) => e.action), 'an update that did not land is in the history').toEqual(['install']);

    // The control: without the lock the same update goes in.
    sh(`rm -f ${repo.dir}/.git/index.lock`);
    const done = await (await request.post(`/api/plugin/${repo.name}/upgrade`, { timeout: 120_000 })).json();
    expect(done.Status, JSON.stringify(done)).toBe('OK');
    expect(repo.installedHead()).toBe(v2);
    expect(exists(ran)).toBe(true);
  } finally {
    sh(`rm -f ${ran}`);
  }
});

test('an update that no longer declares a package releases it', async ({ request }) => {
  const repo = newRepo('fpp-tests-part-drop');
  installFakeApt({ available: ['fpp-tests-pkg-ok', 'fpp-tests-pkg-kept'] });
  try {
    const deps = (...packages: string[]) => ({ dependencies: { packages } });
    repo.init(deps('fpp-tests-pkg-ok', 'fpp-tests-pkg-kept'));
    expect((await installPlugin(request, repo.info())).Status).toBe('OK');
    expect(claimed(repo.name).sort()).toEqual(['fpp-tests-pkg-kept', 'fpp-tests-pkg-ok']);

    repo.setInfo(deps('fpp-tests-pkg-kept'), 'v2');
    const out = await streamed(request.post(`/api/plugin/${repo.name}/upgrade?stream=true`, { timeout: 180_000 }));
    expect(out).toContain(`No longer declared by '${repo.name}': fpp-tests-pkg-ok.`);
    expect(claimed(repo.name)).toEqual(['fpp-tests-pkg-kept']);
    const left = Object.keys(fakeAptState().installed);
    expect(left).toContain('fpp-tests-pkg-kept');
    expect(left).not.toContain('fpp-tests-pkg-ok');
    expect(historyOf(repo.name).pop()?.fppPackages).toEqual({ removed: ['fpp-tests-pkg-ok:all'] });
  } finally {
    removeFakeApt();
    sh(`rm -f ${USERPACKAGES}`);
  }
});

test("the packages and apt sources a plugin's update and uninstall scripts change are reported and recorded", async ({ request }) => {
  const repo = newRepo('fpp-tests-part-apt');
  const list = (n: string) => `/etc/apt/sources.list.d/fpp-tests-${n}.list`;
  installFakeApt({ installed: { 'fpp-tests-pkg-upg': { version: '1.0' }, 'fpp-tests-pkg-held': { hold: true } } });
  try {
    writeFile(list('old'), '# fpp-tests\n');
    repo.init();
    expect((await installPlugin(request, repo.info())).Status).toBe('OK');
    repo.commit('v2', {
      // The new version goes into fake-apt's state; apt-mark then writes it out as dpkg would.
      'scripts/fpp_upgrade.sh': `#!/bin/sh
sed -i 's/"version": *"1.0"/"version": "2.0"/' /tmp/fpp-tests-apt/state.json
apt-mark unhold fpp-tests-pkg-held
echo '# changed' >> ${list('old')}
echo '# fpp-tests' > ${list('new')}
`,
      'scripts/fpp_uninstall.sh': `#!/bin/sh\napt-get remove -y fpp-tests-pkg-held\nrm -f ${list('old')} ${list('new')}\n`,
    });
    const up = await streamed(request.post(`/api/plugin/${repo.name}/upgrade?stream=true`, { timeout: 180_000 }));
    expect(up).toContain(`System packages changed while ${repo.name}'s upgrade script was running: ` +
      'version changed 1 (fpp-tests-pkg-upg); hold released 1 (fpp-tests-pkg-held); ' +
      'apt sources/keys/pins 2 (sources.list.d/fpp-tests-new.list (added), sources.list.d/fpp-tests-old.list (changed)).');
    expect(historyOf(repo.name).pop()?.packages).toEqual({
      changed: ['fpp-tests-pkg-upg:all 1.0 -> 2.0'], unheld: ['fpp-tests-pkg-held:all'],
      aptFiles: [`${list('new')} (added)`, `${list('old')} (changed)`],
    });

    const gone = await streamed(request.delete(`/api/plugin/${repo.name}?stream=true`, { timeout: 180_000 }));
    expect(gone).toContain(`System packages changed while ${repo.name}'s uninstall script was running: removed 1 (fpp-tests-pkg-held)`);
    expect(historyOf(repo.name).pop()).toMatchObject({
      action: 'uninstall',
      packages: { removed: ['fpp-tests-pkg-held:all'], aptFiles: [`${list('new')} (removed)`, `${list('old')} (removed)`] },
    });
  } finally {
    sh(`rm -f ${list('old')} ${list('new')}`);
    removeFakeApt();
  }
});

test('a plugin is refused before it is cloned when the player has no apt or pip for it, or no credentials', async ({ request }) => {
  const repo = newRepo('fpp-tests-part-refused');
  repo.init();
  const apt = '/usr/bin/apt-get';
  const refused = async (extra: Record<string, unknown>) => {
    const out = await installPluginStreamed(request, repo.info(extra));
    expect(repo.installed(), out).toBe(false);
    expect(out, 'it was cloned first').not.toContain(`Installing plugin ${repo.name}`);
    return out;
  };
  try {
    // A system FPP runs on that has no apt (macOS, Fedora).
    sh(`mv ${apt} ${apt}.fpp-tests`);
    expect(await refused({ dependencies: { packages: ['fpp-tests-pkg'] } })).toMatch(
      new RegExp(`ERROR: '${repo.name}' requires system packages \\(fpp-tests-pkg\\) but .* does not support system packages\\. Refusing to install\\.`));
    // Declared only in the repository: seen once it is cloned, and the clone goes again.
    repo.setInfo({ dependencies: { packages: ['fpp-tests-pkg'] } });
    const late = await installPluginStreamed(request, repo.info());
    expect(late).toContain(`Removing the partial install of '${repo.name}'.`);
    expect(exists(repo.dir), late).toBe(false);
  } finally {
    sh(`[ ! -e ${apt}.fpp-tests ] || mv ${apt}.fpp-tests ${apt}`);
  }
  try {
    // No pip.
    writeFile('/usr/local/bin/python3', '#!/bin/sh\n[ "$1 $2" = "-m pip" ] && exit 1\nexec /usr/bin/python3 "$@"\n', '755');
    expect(await refused({ dependencies: { python: ['fpp-tests-pydep'] } }))
      .toContain(`'${repo.name}' requires Python package dependencies but 'pip' is not available on this system. Refusing to install.`);
  } finally {
    sh('rm -f /usr/local/bin/python3');
  }
  // A private plugin, and no GitHub user or token in the settings.
  setSettingInFile('gitHubUser', undefined);
  setSettingInFile('gitHubPAT', undefined);
  expect(await refused({ srcURL: `https://github.com/fpp-tests/${repo.name}.git`, useCredentials: 1 })).toContain(
    'Use Credentials was selected but GitHub user name and/or Personal Access Token are not configured on the Developer settings page.');

  const nameless = await installPlugin(request, { name: repo.name, srcURL: repo.url });
  expect(nameless).toEqual({ Status: 'Error', Message: 'Invalid pluginInfo (missing repoName)' });
  expect(exists(repo.dir)).toBe(false);
});

test('a chain of plugins that need one another without end is refused, and none of them stays', async ({ request }) => {
  // Ten, each needing the next: FPP stops at the ninth it would add.
  const chain = Array.from({ length: 10 }, (_, i) => newRepo(`fpp-tests-part-chain${i}`));
  const infos: Record<string, unknown> = {};
  chain.forEach((r, i) => {
    const deps = i < 9 ? { dependencies: { plugins: [chain[i + 1].name] } } : {};
    r.init(deps);
    infos[r.name] = r.info(deps);
  });
  const list = new ListedPlugins(infos);
  list.start();
  try {
    const out = await installPluginStreamed(request, infos[chain[0].name] as Record<string, unknown>);
    expect(out).toContain(`plugin dependency chain too deep at '${chain[9].name}'; aborting.`);
    expect(out).toContain(`refusing to complete install of '${chain[0].name}' -- a required dependency could not be installed.`);
    expect(chain.filter((r) => exists(r.dir)).map((r) => r.name), out).toEqual([]);
    // The control: the last two alone are a chain it does install.
    const ok = await installPlugin(request, infos[chain[8].name] as Record<string, unknown>);
    expect(ok.Status, JSON.stringify(ok)).toBe('OK');
    expect([chain[8].installed(), chain[9].installed()]).toEqual([true, true]);
  } finally {
    list.stop();
  }
});

test('installing a plugin that is there already records its disclosure only when it is the one accepted', async ({ request }) => {
  // A Reinstall All that finds a plugin already back, as another one's
  // dependency: what was accepted for it still counts.
  const repo = newRepo('fpp-tests-part-there');
  repo.init({ privacy: blockA });
  clonePlugin(repo);
  const already = { Status: 'Error', Message: `The (${repo.name}) plugin is already installed` };
  expect(await installPlugin(request, repo.info({ privacyAccepted: blockB }))).toEqual(already);
  expect(privacyRecord(repo.name), 'a disclosure that is not the installed one was recorded').toBeUndefined();
  expect(await installPlugin(request, repo.info({ privacyAccepted: blockA }))).toEqual(already);
  expect(privacyRecord(repo.name)).toMatchObject({ privacy: blockA, sha: repo.head() });
});

test('a plugin that is not there, or is only half there, is said to be so', async ({ request }) => {
  const NONE = 'fpp-tests-part-none';
  const HALF = 'fpp-tests-part-half';
  const get = async (path: string) => (await request.get(`/api/plugin/${path}`)).json();
  // "-x" is no plugin name: it would be an option to the scripts it is given to.
  for (const name of [NONE, '-x']) {
    expect(await get(name)).toEqual({ Status: 'Error', Message: 'Plugin is not installed' });
    expect(await get(`${name}/privacy`)).toEqual({ Status: 'Error', Message: 'Plugin is not installed' });
  }
  expect(await uninstallPlugin(request, NONE)).toEqual({ Status: 'Error', Message: `The plugin (${NONE}) is not installed` });
  expect(await uninstallPlugin(request, '-x')).toEqual({ Status: 'Error', Message: 'Plugin is not installed' });
  expect(await (await request.post('/api/plugin/-x/upgrade')).json()).toEqual({ Status: 'Error', Message: 'Plugin is not installed' });
  const notes = await request.get('/api/plugin/-x/releaseNotes');
  expect(notes.status()).toBe(404);
  expect((await notes.json()).Message).toBe('Plugin is not installed');

  // A directory with no pluginInfo.json, as an interrupted clone leaves:
  // not listed, and it can be removed.
  sh(`mkdir -p ${PLUGINS}/${HALF}`);
  try {
    expect(await get(HALF)).toEqual({ Status: 'Error', Message: 'pluginInfo.json does not exist' });
    expect(await (await request.get('/api/plugin')).json()).not.toContain(HALF);
    const gone = await uninstallPlugin(request, HALF);
    expect(gone.Status, JSON.stringify(gone)).toBe('OK');
    expect(exists(`${PLUGINS}/${HALF}`)).toBe(false);
  } finally {
    sh(`rm -rf ${PLUGINS}/${HALF}`);
  }
});

test('what was accepted for an uninstalled plugin is kept for 90 days', async ({ request }) => {
  const names = ['fpp-tests-part-old', 'fpp-tests-part-recent', 'fpp-tests-part-now'];
  const [old, recent, now] = names.map(newRepo);
  const installThenRemove = async (r: PluginRepo) => {
    r.init({ privacy: blockA });
    expect((await installPlugin(request, r.info({ privacyAccepted: blockA }))).Status).toBe('OK');
    expect((await uninstallPlugin(request, r.name)).Status).toBe('OK');
  };
  await installThenRemove(old);
  await installThenRemove(recent);
  const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
  const record = JSON.parse(readFile(PRIVACY));
  record.plugins[old.name].uninstalledAt = daysAgo(91);
  record.plugins[recent.name].uninstalledAt = daysAgo(89);
  writeFile(PRIVACY, JSON.stringify(record));

  await installThenRemove(now);
  expect(privacyRecord(old.name)).toBeUndefined();
  expect(privacyRecord(recent.name)?.privacy).toEqual(blockA);
  expect(privacyRecord(now.name)).toHaveProperty('uninstalledAt');
});
