import { test, expect } from './fixtures';
import { container } from './container';
import { PluginRepo, exists, sh } from './plugin-backfill';
import { restoreState, saveState } from './plugin-repo';
import { setSettingInFile, snapshotSettings } from './settings-file';
import { blockA, blockB, button, growl, installAccepted, knows, openDetail, openInstalled, progressDone } from './plugin-page-flow';

// A Reinstall uninstalls first, so a plugin the page then could not install
// again must not be touched: one whose changed privacy disclosure could not be
// read, and one whose plugin info does not say what to install.
// (plugin-reinstall-privacy-review.spec.ts has the repository that is gone.)

test.skip(!container, 'installs plugins from repositories inside the run-web.sh container');
test.describe.configure({ timeout: 300_000 });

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
const stray = (r: PluginRepo) => `${r.dir}/fpp-tests-stray.txt`;

test('a plugin whose changed disclosure cannot be read is left installed by Reinstall and by Reinstall All', async ({ page, request, baseURL }) => {
  const unread = newRepo('fpp-tests-la-unread');
  const fine = newRepo('fpp-tests-la-fine');
  await installAccepted(request, unread, blockA);
  await installAccepted(request, fine);
  unread.setInfo({ privacy: blockB }, 'changed');
  for (const r of [unread, fine]) sh(`echo stray > ${stray(r)}`);
  await openInstalled(page, baseURL!, [unread.name, fine.name]);
  let asked = 0;
  await page.route(`**/api/plugin/${unread.name}/privacy?target=reinstall`, (route) => {
    asked++;
    return route.fulfill({ status: 500, body: 'fpp-tests' });
  });

  await button(await openDetail(page, unread.name), 'Reinstall').click();
  await button(page.locator('#reinstallPluginDialog'), 'Reinstall').click();
  await expect(growl(page, `Could not read the privacy disclosure of ${unread.name}. Nothing was changed.`)).toBeVisible({ timeout: 60_000 });
  expect(asked).toBe(1);
  await expect(page.locator('#pluginsProgressPopup')).toHaveCount(0);
  expect(exists(stray(unread))).toBe(true);

  setSettingInFile('pluginReinstallNeededAfterOS', `${fine.name},${unread.name}`);
  await page.goto('/plugins.php?action=reinstallAll');
  await knows(page, [unread.name, fine.name]);
  await button(page.locator('#reinstallAllPluginsDialog'), 'Reinstall All').click();
  const log = await progressDone(page, 240_000);
  expect(log).toContain(`Left installed as they were (could not be checked): ${unread.name}`);
  expect(exists(stray(unread)), 'uninstalled without its disclosure being shown').toBe(true);
  // The control: the other one was reinstalled.
  expect(fine.installed(), log).toBe(true);
  expect(exists(stray(fine))).toBe(false);
});

test('a plugin whose info does not say what to install is left installed by Reinstall All', async ({ page, request, baseURL }) => {
  const bare = newRepo('fpp-tests-la-bare');
  const fine = newRepo('fpp-tests-la-fine');
  await installAccepted(request, bare);
  await installAccepted(request, fine);
  bare.setInfo({ versions: [] }, 'no versions');
  sh(`git -c safe.directory='*' -C ${bare.dir} pull -q`);
  for (const r of [bare, fine]) sh(`echo stray > ${stray(r)}`);
  setSettingInFile('pluginReinstallNeededAfterOS', `${fine.name},${bare.name}`);
  await openInstalled(page, baseURL!, [bare.name, fine.name], [], '/plugins.php?action=reinstallAll');
  await button(page.locator('#reinstallAllPluginsDialog'), 'Reinstall All').click();
  const log = await progressDone(page, 240_000);
  expect(log).toContain(`Skipped (no plugin info, left installed): ${bare.name}`);
  expect(exists(stray(bare)), log).toBe(true);
  expect(fine.installed(), log).toBe(true);
  expect(exists(stray(fine))).toBe(false);
});
