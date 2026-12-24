import { test, expect } from './fixtures';
import { container, docker } from './container';
import { PluginRepo, PLUGINS, exists, history, pluginInfo, privacyRecord, restoreState, saveState, sh } from './plugin-repo';
import { setSettingInFile, settingInFile, snapshotSettings } from './settings-file';

// An update whose code landed but whose own upgrade script failed says so,
// rather than blaming git.  Fixed in fpp 0e37a62ff ("fix(plugins): say which
// phase of a plugin upgrade failed"): upgrade_plugin returned the script's rc
// as its own and UpgradePlugin() reported any non-zero rc as "Could not run
// git pull", so a plugin whose fpp_upgrade.sh failed looked like a git
// problem.  Now the code phase and the script phase are told apart.
//
// The install it starts from is a non-streaming POST /api/plugin read with
// .json(): fpp ebcc539e0 ("fix(api): return valid JSON from non-streaming POST
// /api/plugin") stopped progress messages being echoed ahead of that JSON.
//
// (Update All's report of the same failure, on the Plugins page, is in
// plugins-page.spec.ts.)

test.skip(!container, 'builds a plugin repository inside the run-web.sh container');

const NAME = 'fpp-tests-upscript';

test('an update whose upgrade script fails says the code was updated and the script failed', async ({ request }) => {
  saveState();
  const repo = new PluginRepo(NAME);
  try {
    repo.commit({ 'pluginInfo.json': pluginInfo(NAME), 'version.txt': '1\n' }, 'v1');
    expect((await (await request.post('/api/plugin', { data: repo.body(), timeout: 120_000 })).json()).Status).toBe('OK');

    const v2 = repo.commit({
      'version.txt': '2\n',
      'scripts/fpp_upgrade.sh': { content: '#!/bin/sh\necho fpp-tests upgrade script ran\nexit 3\n', mode: '755' },
    }, 'v2');
    const r = await request.post(`/api/plugin/${NAME}/upgrade`, { timeout: 120_000 });
    const body = await r.json();
    // The control: the code did land.
    expect(sh(`git -C ${PLUGINS}/${NAME} rev-parse HEAD`).trim(), JSON.stringify(body)).toBe(v2);
    expect(body.Status).toBe('Error');
    expect(body.Message, 'the failed script was reported as a git failure').toMatch(/was updated, but its install\/upgrade script failed/);
  } finally {
    repo.remove();
    restoreState([NAME]);
  }
});

test('an update while another check holds the plugin is refused and changes nothing', async ({ request }) => {
  // A second git fetch in the same clone fails on the first one's lock files,
  // so the update waits 30 s for its turn and then says why it gave up.
  test.setTimeout(180_000);
  saveState();
  const repo = new PluginRepo(NAME);
  const lock = `/home/fpp/media/cache/plugin-fetch-${NAME}.lock`;
  const release = () => sh(`pkill -f '[f]lock -o ${lock}'; true`);
  try {
    const v1 = repo.commit({ 'pluginInfo.json': pluginInfo(NAME), 'version.txt': '1\n' }, 'v1');
    expect((await (await request.post('/api/plugin', { data: repo.body(), timeout: 120_000 })).json()).Status).toBe('OK');
    const v2 = repo.commit({ 'version.txt': '2\n' }, 'v2');

    sh(`mkdir -p /home/fpp/media/cache && touch ${lock} && chmod 666 ${lock}`);
    docker('exec', '-d', container, 'flock', '-o', lock, 'sleep', '170');
    await expect.poll(() => sh(`flock -n ${lock} true && echo free || echo held`).trim()).toBe('held');
    const refused = await (await request.post(`/api/plugin/${NAME}/upgrade`, { timeout: 120_000 })).json();
    expect(refused.Status).toBe('Error');
    expect(refused.Message).toMatch(/another check of this plugin is still running.*Nothing was changed/);
    expect(head()).toBe(v1);

    const streamed = await (await request.post(`/api/plugin/${NAME}/upgrade?stream=true`, { timeout: 120_000 })).text();
    expect(streamed).toContain(`Waiting for another check of ${NAME} to finish`);
    expect(streamed).toMatch(/Nothing was changed\.\s+Done\s*$/);
    expect(head()).toBe(v1);

    // The control: once the other check is done, the same update goes through.
    release();
    await expect.poll(() => sh(`flock -n ${lock} true && echo free || echo held`).trim()).toBe('free');
    const done = await (await request.post(`/api/plugin/${NAME}/upgrade`, { timeout: 120_000 })).json();
    expect(done.Status, JSON.stringify(done)).toBe('OK');
    expect(head()).toBe(v2);
  } finally {
    release();
    repo.remove();
    restoreState([NAME]);
  }
});

const head = () => sh(`git -C ${PLUGINS}/${NAME} rev-parse HEAD`).trim();
// The Plugins page's own way: the answer is the progress shown in its popup.
const streamedUpgrade = async (request: any) =>
  (await request.post(`/api/plugin/${NAME}/upgrade?stream=true`, { timeout: 120_000 })).text();

test('a streamed update that would land an unseen disclosure, or cannot fetch, says why and changes nothing', async ({ request }) => {
  const A = { sends: [{ to: 'example.invalid', what: 'fpp-tests A' }], remoteAccess: 'none' };
  const B = { sends: [{ to: 'other.invalid', what: 'fpp-tests B' }], remoteAccess: 'none' };
  saveState();
  const repo = new PluginRepo(NAME);
  try {
    const v1 = repo.commit({ 'pluginInfo.json': pluginInfo(NAME, { privacy: A }) }, 'v1');
    const got = await (await request.post('/api/plugin', { data: repo.body({ privacyAccepted: A }), timeout: 120_000 })).json();
    expect(got.Status, JSON.stringify(got)).toBe('OK');

    // Update All and a script post no acceptance.
    const v2 = repo.commit({
      'pluginInfo.json': pluginInfo(NAME, { privacy: B }),
      'scripts/fpp_upgrade.sh': { content: `#!/bin/sh\ntouch /tmp/${NAME}-ran\n`, mode: '755' },
    }, 'v2');
    const unseen = await streamedUpgrade(request);
    expect(unseen).toContain(`ERROR: The privacy disclosure of '${NAME}' has changed since it was installed. Review it on the Plugins page and press Update there.`);
    expect(unseen).toMatch(/\nDone\s*$/);
    expect(head(), unseen).toBe(v1);
    expect(exists(`/tmp/${NAME}-ran`), "the new version's upgrade script ran").toBe(false);
    expect(privacyRecord(NAME)?.privacy).toEqual(A);

    // The repository cannot be reached (a player with no Internet).
    sh(`mv ${repo.bare} ${repo.bare}.gone`);
    const offline = await streamedUpgrade(request);
    sh(`mv ${repo.bare}.gone ${repo.bare}`);
    expect(offline).toContain(`Could not fetch updates for '${NAME}' (offline, or the repository is unreachable). Nothing was changed.`);
    expect(offline).toMatch(/\nDone\s*$/);
    expect(head(), offline).toBe(v1);
    expect(exists(`/tmp/${NAME}-ran`), 'the upgrade script of a version that was not fetched ran').toBe(false);
    expect(history(NAME).map((e) => e.action)).toEqual(['install']);

    // The control: accepted, the same update lands and its script runs.
    const ok = await (await request.post(`/api/plugin/${NAME}/upgrade`, { data: { privacyAccepted: B }, timeout: 120_000 })).json();
    expect(ok.Status, JSON.stringify(ok)).toBe('OK');
    expect(head()).toBe(v2);
    expect(exists(`/tmp/${NAME}-ran`)).toBe(true);
  } finally {
    sh(`rm -rf /tmp/${NAME}-ran ${repo.bare}.gone`);
    repo.remove();
    restoreState([NAME]);
  }
});

test('an update that newly depends on another plugin names it, and does not install it', async ({ request }) => {
  const HAVE = 'fpp-tests-uphave';
  saveState();
  const repo = new PluginRepo(NAME);
  try {
    repo.commit({ 'pluginInfo.json': pluginInfo(NAME) }, 'v1');
    expect((await (await request.post('/api/plugin', { data: repo.body(), timeout: 120_000 })).json()).Status).toBe('OK');
    sh(`mkdir -p ${PLUGINS}/${HAVE}`);
    const v2 = repo.commit({ 'pluginInfo.json': pluginInfo(NAME, {
      dependencies: { plugins: ['fpp-tests-upneeded', HAVE, { repoName: 'fpp-tests-upneeded2' }] } }) }, 'v2');
    const out = await streamedUpgrade(request);
    expect(out).toContain(`'${NAME}' now depends on plugin(s) not installed here: fpp-tests-upneeded, fpp-tests-upneeded2. Install them from the Plugins page.`);
    expect(exists(`${PLUGINS}/fpp-tests-upneeded`)).toBe(false);
    expect(head(), out).toBe(v2);
  } finally {
    sh(`rm -rf ${PLUGINS}/${HAVE}`);
    repo.remove();
    restoreState([NAME]);
  }
});

test('an update fppd cannot load asks for an FPPD restart', async ({ request }) => {
  // fppd runs v1; v2 says it is a compiled plugin and has no library, as one
  // whose build failed.  The files are updated and fppd runs neither version.
  const files = (v: string, kind: string) => ({
    'pluginInfo.json': pluginInfo(NAME),
    'version.txt': `${v}\n`,
    'callbacks.sh': { content: `#!/bin/sh\ncase "$1" in --list) echo ${kind} ;; esac\nexit 0\n`, mode: '755' },
  });
  saveState();
  const restoreSettings = snapshotSettings();
  const repo = new PluginRepo(NAME);
  try {
    repo.commit(files('1', 'playlist'), 'v1');
    expect((await (await request.post('/api/plugin', { data: repo.body(), timeout: 120_000 })).json()).Status).toBe('OK');
    setSettingInFile('restartFlag', '0');

    // The control: a version fppd can load is swapped in with no restart.
    repo.commit(files('2', 'playlist'), 'v2');
    const swapped = await (await request.post(`/api/plugin/${NAME}/upgrade`, { timeout: 120_000 })).json();
    expect(swapped).toEqual({ restartRequired: false, Status: 'OK', Message: '' });
    expect(settingInFile('restartFlag')).toBe('0');

    const v3 = repo.commit(files('3', 'c++'), 'v3');
    const out = await streamedUpgrade(request);
    expect(out).toMatch(new RegExp(`FPPD could not swap in the updated ${NAME} \\(.*did not load.*\\)\\. Restart FPPD to finish the update\\.`));
    expect(head()).toBe(v3);
    // What every page's "FPPD restart required" banner is drawn from.
    expect(settingInFile('restartFlag'), out).toBe('1');
  } finally {
    await request.post(`/api/fppd/plugin/${NAME}/unload`);
    restoreSettings();
    repo.remove();
    restoreState([NAME]);
  }
});

test('an install whose own script fails is installed, says so, and is recorded as such; a second install is refused', async ({ request }) => {
  saveState();
  const repo = new PluginRepo(NAME);
  try {
    const v1 = repo.commit({
      'pluginInfo.json': pluginInfo(NAME),
      'scripts/fpp_install.sh': { content: '#!/bin/sh\necho fpp-tests install script ran\nexit 3\n', mode: '755' },
    }, 'v1');
    const out = await (await request.post('/api/plugin?stream=true', { data: repo.body(), timeout: 120_000 })).text();
    expect(out).toContain('fpp-tests install script ran');
    expect(out).toMatch(new RegExp(`Installed plugin '${NAME}', but its install script failed \\(rc=\\d+\\); see logs/fpp_plugin_manager\\.log`));
    expect(head()).toBe(v1);
    expect(history(NAME)).toEqual([expect.objectContaining({ action: 'install', scriptFailed: true })]);

    // Installing over it (a second tab, a script) leaves the copy that is there.
    repo.commit({ 'version.txt': '2\n' }, 'v2');
    const again = await (await request.post('/api/plugin', { data: repo.body(), timeout: 120_000 })).json();
    expect(again).toEqual({ Status: 'Error', Message: `The (${NAME}) plugin is already installed` });
    const streamed = await (await request.post('/api/plugin?stream=true', { data: repo.body(), timeout: 120_000 })).text();
    expect(streamed).toMatch(new RegExp(`^The \\(${NAME}\\) plugin is already installed\\s+Done\\s*$`));
    expect(head()).toBe(v1);
    expect(history(NAME)).toHaveLength(1);
  } finally {
    repo.remove();
    restoreState([NAME]);
  }
});
