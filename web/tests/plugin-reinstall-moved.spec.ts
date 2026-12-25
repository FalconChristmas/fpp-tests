import { test, expect } from './fixtures';
import { container } from './container';
import { MEDIA, PluginRepo, clonePlugin, exists, historyOf, installPlugin, sh, writeFile } from './plugin-backfill';
import { privacyRecord, restoreState, saveState } from './plugin-repo';
import { snapshotSettings } from './settings-file';
import { ListedPlugins } from './listed-plugins';
import { blockA, blockB, button, growl, installAccepted, openDetail, openInstalled, progressDone } from './plugin-page-flow';

// Plugins whose code, or whose disclosure, is no longer where the installed
// copy came from: another branch for this FPP, a repository that has moved, a
// disclosure only the plugin list has.  And how FPP judges where a plugin
// came from.  GitHub addresses are mapped to repositories in the player with
// git's insteadOf, and the plugin list is the test's (listed-plugins.ts), so
// nothing goes out.

test.skip(!container, 'installs plugins from repositories inside the run-web.sh container');
test.describe.configure({ timeout: 240_000 });

const repos: PluginRepo[] = [];
function newRepo(name: string): PluginRepo {
  const r = new PluginRepo(name);
  repos.push(r);
  return r;
}

const mapped: string[] = [];
// Has git in the player fetch $url from $repo.
function mapURL(url: string, repo: PluginRepo) {
  mapped.push(repo.url);
  sh(`git config --system url.${repo.url}.insteadOf ${url}`);
}

let restoreSettings: () => void;
let list: ListedPlugins | undefined;
test.beforeEach(() => {
  saveState();
  restoreSettings = snapshotSettings();
});
test.afterEach(() => {
  list?.stop();
  list = undefined;
  for (const u of mapped.splice(0)) sh(`git config --system --remove-section url.${u} 2>/dev/null || true`);
  const names = repos.map((r) => r.name);
  for (const r of repos.splice(0)) r.remove();
  sh(`rm -f ${names.map((n) => `/tmp/cache_plugin_info_${n}.cache*`).join(' ')}`);
  restoreState(names);
  restoreSettings();
});

test("Reinstall moves a plugin to the branch it has for this FPP, after showing that branch's disclosure", async ({ page, request, baseURL }) => {
  // A plugin with a branch per FPP release, installed from the old one:
  // Update stays on it, Reinstall lands the new one.
  const repo = newRepo('fpp-tests-mov-branch');
  const versions = [{ minFPPVersion: '0', maxFPPVersion: '0', branch: 'next' }];
  const old = await installAccepted(request, repo, blockA, { versions });
  sh(`cd ${repo.src} && git checkout -q -b next`);
  writeFile(`${repo.src}/pluginInfo.json`, JSON.stringify(repo.info({ versions, privacy: blockB })));
  const next = sh(`set -e; cd ${repo.src}; git -c user.name=t -c user.email=t@t commit -q -a -m next
    git push -q origin next; git rev-parse HEAD; git checkout -q master`).trim();

  const check = await (await request.post(`/api/plugin/${repo.name}/updates`, { data: '', timeout: 120_000 })).json();
  expect(check).toMatchObject({
    Status: 'OK', updatesAvailable: 0, privacyChanged: false, reinstallPrivacyChanged: true, reinstallTarget: { branch: 'next', sha: '' },
  });
  const status = async (q: string) => (await request.get(`/api/plugin/${repo.name}/privacy${q}`)).json();
  expect(await status('')).toMatchObject({ target: 'upgrade', changed: false, pending: blockA });
  expect(await status('?target=reinstall')).toMatchObject({
    target: 'reinstall', changed: true, accepted: blockA, pending: blockB, reinstallTarget: { branch: 'next', sha: '' },
  });
  expect(repo.installedHead()).toBe(old);

  await openInstalled(page, baseURL!, [repo.name]);
  await button(await openDetail(page, repo.name), 'Reinstall').click();
  await button(page.locator('#reinstallPluginDialog'), 'Reinstall').click();
  const review = page.locator('#confirmReinstallDialog');
  await expect(review).toBeVisible({ timeout: 60_000 });
  await expect(review).toContainText('stats.fpp-tests.invalid');
  await button(review, 'Accept and reinstall').click();
  const log = await progressDone(page);
  expect(repo.installedHead(), log).toBe(next);
  expect(privacyRecord(repo.name)?.privacy).toEqual(blockB);
});

test('a plugin whose repository has moved is brought back from its new address by Reinstall', async ({ page, baseURL }) => {
  const repo = newRepo('fpp-tests-mov-moved');
  const now = `https://github.com/fpp-tests/${repo.name}.git`;
  mapURL(now, repo);
  repo.init({ srcURL: now });
  clonePlugin(repo);
  sh(`git -C ${repo.dir} remote set-url origin /tmp/fpp-tests-mov-gone.git; echo stray > ${repo.dir}/fpp-tests-stray.txt`);
  list = new ListedPlugins({ [repo.name]: repo.info({ srcURL: now }) });
  list.start();

  await openInstalled(page, baseURL!, [repo.name]);
  await button(await openDetail(page, repo.name), 'Reinstall').click();
  await button(page.locator('#reinstallPluginDialog'), 'Reinstall').click();
  await expect(growl(page, `${repo.name}: the installed copy can no longer fetch from where it was cloned. ` +
    'Update cannot run; use Reinstall to clone it afresh.')).toBeVisible({ timeout: 60_000 });
  const log = await progressDone(page);
  expect(repo.installed(), log).toBe(true);
  expect(exists(`${repo.dir}/fpp-tests-stray.txt`)).toBe(false);
  expect(sh(`git -c safe.directory='*' -C ${repo.dir} config --get remote.origin.url`).trim()).toBe(now);
});

test("the disclosure of a plugin whose repository has no pluginInfo.json is the plugin list's", async ({ request }) => {
  const repo = newRepo('fpp-tests-mov-listed');
  repo.init();
  repo.commit('no info', { 'pluginInfo.json': null, README: 'fpp-tests\n' });
  const listed = repo.info({ privacy: blockA });
  list = new ListedPlugins({ [repo.name]: listed });
  list.start();
  const infoURL = `http://127.0.0.1:8781/fpp-tests-info/${repo.name}.json`;
  const r = await installPlugin(request, { ...listed, infoURL, privacyAccepted: blockA });
  expect(r.Status, JSON.stringify(r)).toBe('OK');
  const status = async () => (await request.get(`/api/plugin/${repo.name}/privacy`)).json();
  expect(await status()).toMatchObject({ changed: false, pending: blockA, source: 'listing' });

  // The list's copy changes; the player keeps the one it has for an hour.
  list.stop();
  sh(`rm -f /tmp/cache_plugin_info_${repo.name}.cache*`);
  list = new ListedPlugins({ [repo.name]: repo.info({ privacy: blockB }) });
  list.start();
  expect(await status()).toMatchObject({ changed: true, accepted: blockA, pending: blockB, source: 'listing' });

  // The plugin no longer listed: the installed copy is all there is to go by.
  list.stop();
  list = new ListedPlugins({ 'fpp-tests-mov-another': {} });
  list.start();
  expect(await status()).toMatchObject({ changed: false, pending: blockA, source: 'installed' });
});

test("a plugin of FPP's own, or on the list, is not an unknown one; one that only says so is", async ({ request }) => {
  const own = newRepo('fpp-tests-mov-own');
  const onList = newRepo('fpp-tests-mov-onlist');
  const fork = newRepo('fpp-tests-mov-fork');
  const at = (owner: string, r: PluginRepo) => `https://github.com/${owner}/${r.name}.git`;
  sh(`sed -i '/^PluginUnknown/d; /^PluginUnverified/d' ${MEDIA}/settings`);
  list = new ListedPlugins({
    [onList.name]: `https://raw.githubusercontent.com/fpp-tests/${onList.name}/master/pluginInfo.json`,
    // Listed from fpp-tests, not from where the fork below is cloned.
    [fork.name]: `https://raw.githubusercontent.com/fpp-tests/${fork.name}/master/pluginInfo.json`,
  });
  list.start();
  const install = async (r: PluginRepo, srcURL: string) => {
    mapURL(srcURL, r);
    r.init({ srcURL });
    const reply = await installPlugin(request, r.info({ srcURL }));
    expect(reply.Status, JSON.stringify(reply)).toBe('OK');
    return historyOf(r.name).pop();
  };
  const source = async () => (await request.get('/api/plugin/source')).json();

  const ownEntry = await install(own, at('FalconChristmas', own));
  expect(ownEntry.source).toBe('official');
  expect(ownEntry).not.toHaveProperty('srcURL');
  expect((await install(onList, at('fpp-tests', onList))).source).toBe('listed');
  expect(await source()).toEqual({ level: 'none' });

  const forked = at('fpp-tests-someone', fork);
  expect(await install(fork, forked)).toMatchObject({ source: 'unknown', srcURL: forked });
  expect(await source()).toEqual({ level: 'unknown', plugins: [{ repoName: fork.name, srcURL: forked, installed: true }] });
});
