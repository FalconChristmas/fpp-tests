import { test, expect } from './fixtures';
import { container, docker } from './container';
import { PluginRepo, PLUGINS, pluginInfo, restoreState, saveState, sh } from './plugin-repo';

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
    const head = () => sh(`git -C ${PLUGINS}/${NAME} rev-parse HEAD`).trim();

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
