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
