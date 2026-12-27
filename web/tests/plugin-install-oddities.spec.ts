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

test("a plugin's Python packages are installed while the window shows pip's output, and a failure refuses the plugin", async ({ request }) => {
  const repo = newRepo('fpp-tests-odd-pip');
  const deps = { dependencies: { python: ['fpp-tests-pydep==1.2', '--index-url=http://127.0.0.1:9/'] } };
  repo.init(deps);
  const pip = (rc: number) => writeFile('/usr/local/bin/python3', `#!/bin/sh
[ "$1 $2" = "-m pip" ] || exec /usr/bin/python3 "$@"
[ "$3" = install ] || { echo "pip 1.0"; exit 0; }
echo "$*" >> /tmp/fpp-tests-pip.log
echo "fpp-tests pip says hello"
exit ${rc}
`, '755');
  try {
    sh('rm -f /tmp/fpp-tests-pip.log');
    pip(1);
    const failed = await installPluginStreamed(request, repo.info(deps));
    expect(failed).toContain('fpp-tests pip says hello');
    expect(failed).toContain(`refusing to complete install of '${repo.name}'`);
    expect(repo.installed()).toBe(false);

    pip(0);
    const out = await installPluginStreamed(request, repo.info(deps));
    expect(out).toContain(`Installing Python package dependencies for ${repo.name} (pip)`);
    expect(out).toContain('fpp-tests pip says hello');
    expect(repo.installed(), out).toBe(true);
    // A name that is an option is a name to pip too.
    expect(readFile('/tmp/fpp-tests-pip.log').trim().split('\n').pop()).toBe(
      '-m pip install --break-system-packages -- fpp-tests-pydep==1.2 --index-url=http://127.0.0.1:9/');
  } finally {
    sh('rm -f /usr/local/bin/python3 /tmp/fpp-tests-pip.log');
  }
});

test('an update that leaves another disclosure than the one accepted is asked about again', async ({ request }) => {
  const repo = newRepo('fpp-tests-odd-block');
  repo.init({ privacy: blockA });
  expect((await installPlugin(request, repo.info({ privacy: blockA, privacyAccepted: blockA }))).Status).toBe('OK');
  expect(privacyRecord(repo.name)!.privacy).toEqual(blockA);

  // The control: an ordinary update keeps the record.
  repo.commit('v2', { 'v.txt': '2\n' });
  expect((await upgrade(request, repo.name)).Status).toBe('OK');
  expect(privacyRecord(repo.name)!.privacy).toEqual(blockA);

  // The update's own script puts in another pluginInfo.json after the check.
  repo.commit('v3', { 'other.json': JSON.stringify(repo.info({ privacy: blockB })), 'scripts/fpp_upgrade.sh': `#!/bin/sh\ncp ${repo.dir}/other.json ${repo.dir}/pluginInfo.json\n` });
  await upgrade(request, repo.name);
  expect(readFile(`${repo.dir}/pluginInfo.json`), 'the control: it is another one').toContain('stats.fpp-tests.invalid');
  expect(privacyRecord(repo.name)?.privacy, 'a disclosure nobody saw counts as accepted').toBeUndefined();
  expect(sh('tail -n 40 /home/fpp/media/logs/fpp_plugin_manager.log')).toContain(
    `The privacy disclosure of '${repo.name}' that was installed is not the one that was accepted`);
});

test("a plugin whose upgrade script fetched a new library is reloaded though its code did not move", async ({ request }) => {
  const repo = newRepo('fpp-tests-odd-lib');
  const names = async () => ((await (await request.get('/api/commands')).json()) as { name: string }[]).map((c) => c.name);
  const LIB = '/tmp/fpp-tests-odd-lib.so';
  // fppd registers the commands of a script plugin when it loads it; here the
  // upgrade script writes them, so they show whether it was loaded again.
  repo.init({}, {
    'callbacks.sh': '#!/bin/sh\ncase "$1" in --list) echo playlist ;; esac\nexit 0\n',
    'scripts/fpp_upgrade.sh': `#!/bin/sh\ncd ${repo.dir}\ncp ${LIB} fpp-tests-prebuilt.so\nmkdir -p commands\ncp /tmp/fpp-tests-odd-commands commands/descriptions.json\n`,
    'commands/run.sh': '#!/bin/sh\nexit 0\n',
    '.gitignore': '*.so\ncommands/descriptions.json\n',
  });
  const next = (lib: string, name: string) => {
    writeFile(LIB, lib);
    writeFile('/tmp/fpp-tests-odd-commands', JSON.stringify([{ name, script: 'run.sh', args: [] }]));
  };
  try {
    next('one', 'FPPTests Odd One');
    expect((await installPlugin(request, repo.info())).Status).toBe('OK');
    expect((await upgrade(request, repo.name)).Status).toBe('OK');
    expect(await names(), 'the control: the first library was loaded').toContain('FPPTests Odd One');

    // The same library again: nothing to reload.
    next('one', 'FPPTests Odd Two');
    expect((await upgrade(request, repo.name)).Status).toBe('OK');
    expect(await names(), 'reloaded for the same library').toContain('FPPTests Odd One');

    next('two', 'FPPTests Odd Three');
    const done = await upgrade(request, repo.name);
    expect(done, JSON.stringify(done)).toMatchObject({ Status: 'OK', restartRequired: false });
    expect(await names(), 'fppd still runs the old library').toContain('FPPTests Odd Three');
  } finally {
    await request.post(`/api/fppd/plugin/${repo.name}/unload`);
    sh(`rm -f ${LIB} /tmp/fpp-tests-odd-commands`);
  }
});

test('a plugin is installed and removed though its history cannot be written, and a line cut short costs only itself', async ({ request }) => {
  const repo = newRepo('fpp-tests-odd-history');
  repo.init();
  sh(`[ ! -e ${HISTORY} ] || mv ${HISTORY} ${HISTORY}.fpp-tests; mkdir ${HISTORY}`);
  try {
    const done = await installPlugin(request, repo.info());
    expect(done.Status, JSON.stringify(done)).toBe('OK');
    expect((await uninstallPlugin(request, repo.name)).Status).toBe('OK');
    expect(exists(repo.dir)).toBe(false);

    // What a power cut leaves: half a line, no line end.
    sh(`rmdir ${HISTORY}; printf '{"at":"2026-01-01T00:00:00+00:00","action":"inst' > ${HISTORY}`);
    expect((await installPlugin(request, repo.info())).Status).toBe('OK');
    expect(historyOf(repo.name).map((e) => e.action)).toEqual(['install']);
    expect(readFile(HISTORY).split('\n')[0]).toMatch(/"inst$/);
  } finally {
    sh(`rm -rf ${HISTORY}; [ ! -e ${HISTORY}.fpp-tests ] || mv ${HISTORY}.fpp-tests ${HISTORY}`);
  }
});

test('the history never keeps the password in a clone address, however it is written', () => {
  const urls = [
    'https://user:fpp-tests-secret@github.com/a/b.git?token=fpp-tests-secret#x',
    'user:fpp-tests-secret@example.invalid:a/b.git',
    'git@example.invalid:a/b.git?token=fpp-tests-secret',
    'https://user:fpp-tests-secret@example.invalid:99999/a/b.git?token=fpp-tests-secret',
    '/home/fpp/a@b.git', '',
  ];
  const got = JSON.parse(php(`require_once 'common/pluginhistory.inc.php';
    echo json_encode(array_map('PluginHistoryURL', json_decode(file_get_contents('php://stdin'))), JSON_UNESCAPED_SLASHES);`, JSON.stringify(urls)));
  expect(got).toEqual([
    'https://github.com/a/b.git', 'example.invalid:a/b.git', 'example.invalid:a/b.git', 'https://example.invalid:99999/a/b.git', '/home/fpp/a@b.git', '',
  ]);
});
