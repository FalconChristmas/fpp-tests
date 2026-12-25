import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container } from './container';
import { PluginRepo, exists, historyOf, sh } from './plugin-backfill';
import { privacyRecord, restoreState, saveState } from './plugin-repo';
import { settingInFile, setSettingInFile, snapshotSettings } from './settings-file';
import { blockA, blockB, button, growl, installAccepted, knows, openDetail, openInstalled, progressDone } from './plugin-page-flow';

// A Reinstall lands the repository's newest version, so when that version
// discloses something else about privacy the Plugins page asks before it
// uninstalls anything: accept, uninstall instead, or (one plugin, not waiting
// for a reinstall after an FPP OS upgrade) cancel.  A plugin that cannot be
// checked is left as it is: uninstalling it could leave the player with
// nothing to install again.  The receiving end is the plugin's directory and
// its privacy record on the player.

test.skip(!container, 'installs plugins from repositories inside the run-web.sh container');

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
  for (const r of repos.splice(0)) {
    r.remove();
    sh(`rm -rf ${r.src}.git.gone`);
  }
  restoreState(names);
  restoreSettings();
});

const review = (page: Page) => page.locator('#confirmReinstallDialog');
const stray = (r: PluginRepo) => `${r.dir}/fpp-tests-stray.txt`;

// Reinstall, from the plugin's details, confirmed.
async function reinstall(page: Page, name: string) {
  await button(await openDetail(page, name), 'Reinstall').click();
  await button(page.locator('#reinstallPluginDialog'), 'Reinstall').click();
}

test('Reinstall to a changed disclosure asks first: Cancel leaves the plugin, Accept reinstalls and records it', async ({ page, request, baseURL }) => {
  test.setTimeout(240_000);
  const repo = newRepo('fpp-tests-ri-accept');
  const before = await installAccepted(request, repo, blockA);
  const tip = repo.setInfo({ privacy: blockB }, 'changed');
  sh(`echo stray > ${stray(repo)}`);
  await openInstalled(page, baseURL!, [repo.name]);

  await reinstall(page, repo.name);
  await expect(review(page)).toBeVisible({ timeout: 60_000 });
  await expect(review(page).locator('.modal-title')).toHaveText(`This reinstall changes the privacy disclosure of ${repo.name}`);
  await expect(review(page)).toContainText('stats.fpp-tests.invalid');
  await expect(review(page)).toContainText('Accept to reinstall, uninstall the plugin instead, or Cancel to leave it as it is.');
  await button(review(page), 'Cancel').click();
  await expect(growl(page, 'Reinstall cancelled. Nothing was changed.')).toBeVisible();
  expect(repo.installedHead(), 'Cancel reinstalled the plugin').toBe(before);
  expect(exists(stray(repo))).toBe(true);
  expect(privacyRecord(repo.name)?.privacy).toEqual(blockA);

  await reinstall(page, repo.name);
  await expect(review(page)).toBeVisible({ timeout: 60_000 });
  await button(review(page), 'Accept and reinstall').click();
  const log = await progressDone(page);
  expect(log).toContain('===== Reinstall complete: 1 of 1 plugin(s) reinstalled successfully =====');
  expect(repo.installedHead(), log).toBe(tip);
  expect(exists(stray(repo)), 'the old copy was not removed').toBe(false);
  expect(privacyRecord(repo.name)?.privacy).toEqual(blockB);
});

test('Uninstall instead on a changed disclosure removes the plugin and, as it said, the one that depends on it', async ({ page, request, baseURL }) => {
  test.setTimeout(240_000);
  const repo = newRepo('fpp-tests-ri-decline');
  const user = newRepo('fpp-tests-ri-user');
  const other = newRepo('fpp-tests-ri-other');
  await installAccepted(request, repo, blockA);
  await installAccepted(request, user, undefined, { dependencies: { plugins: [repo.name] } });
  await installAccepted(request, other);
  repo.setInfo({ privacy: blockB }, 'changed');
  await openInstalled(page, baseURL!, [repo.name, user.name, other.name]);

  await reinstall(page, repo.name);
  await expect(review(page)).toBeVisible({ timeout: 60_000 });
  await expect(review(page)).toContainText(`Uninstalling it also uninstalls ${user.name}, which depends on it.`);
  await button(review(page), 'Uninstall instead').click();
  const log = await progressDone(page);
  expect(log).toContain(`Removing, not reinstalling (privacy disclosure not accepted): ${repo.name}, ${user.name}`);
  expect(repo.installed(), log).toBe(false);
  expect(user.installed(), 'a plugin was left without the one it depends on').toBe(false);
  // The control: a plugin that has nothing to do with it stays.
  expect(other.installed()).toBe(true);
  // A real uninstall, not the first half of a reinstall.
  const last = historyOf(repo.name).pop();
  expect(last).toMatchObject({ action: 'uninstall' });
  expect(last).not.toHaveProperty('reinstall');
});

test('after an FPP OS upgrade a changed disclosure is accepted or the plugin uninstalled: there is no Cancel', async ({ page, request, baseURL }) => {
  test.setTimeout(180_000);
  const repo = newRepo('fpp-tests-ri-os');
  await installAccepted(request, repo, blockA);
  const tip = repo.setInfo({ privacy: blockB }, 'changed');
  setSettingInFile('pluginReinstallNeededAfterOS', repo.name);
  await openInstalled(page, baseURL!, [repo.name]);

  await reinstall(page, repo.name);
  await expect(review(page)).toBeVisible({ timeout: 60_000 });
  await expect(review(page)).toContainText(
    'After the FPP OS upgrade this plugin no longer works as it is: accept to reinstall it, or uninstall it instead.');
  await expect(review(page).locator('.modal-footer button')).toHaveText(['Accept and reinstall', 'Uninstall instead']);
  await expect(review(page).locator('#modalCloseButton')).toBeDisabled();
  await button(review(page), 'Accept and reinstall').click();
  await progressDone(page);
  expect(repo.installedHead()).toBe(tip);
  // It no longer waits for a reinstall.
  expect(settingInFile('pluginReinstallNeededAfterOS') ?? '').toBe('');
});

test("Reinstall All after an FPP OS upgrade asks about each changed disclosure before it touches a plugin", async ({ page, request, baseURL }) => {
  test.setTimeout(300_000);
  const a = newRepo('fpp-tests-riall-a');
  const b = newRepo('fpp-tests-riall-b');
  const same = newRepo('fpp-tests-riall-c');
  await installAccepted(request, a, blockA);
  await installAccepted(request, b, blockA);
  await installAccepted(request, same, blockA);
  const tip = a.setInfo({ privacy: blockB }, 'changed');
  b.setInfo({ privacy: blockB }, 'changed');
  for (const r of [a, b, same]) sh(`echo stray > ${stray(r)}`);
  // As FPP's boot leaves it.
  setSettingInFile('pluginReinstallNeededAfterOS', '1');

  // The warning's Fix button leads here: the page asks at once, and drops the
  // action from its address so that a reload does not ask again.
  await openInstalled(page, baseURL!, [a.name, b.name, same.name], [], '/plugins.php?action=reinstallAll');
  await expect(page).not.toHaveURL(/action=/);
  await button(page.locator('#reinstallAllPluginsDialog'), 'Reinstall All').click();

  const intro = page.locator('#privacyReviewIntroDialog');
  await expect(intro).toBeVisible({ timeout: 90_000 });
  await expect(intro.locator('.modal-title')).toHaveText('Reinstall All: review 2 privacy disclosures');
  await expect(intro.locator('ol li')).toHaveText([a.name, b.name]);
  await expect(intro.locator('.modal-footer button')).toHaveText(['Start']);
  await button(intro, 'Start').click();

  await expect(review(page).locator('.modal-title')).toHaveText(`${a.name} (1 of 2)`);
  await expect(review(page).locator('.modal-footer button')).toHaveText(['Accept and reinstall this plugin', 'Uninstall instead']);
  await button(review(page), 'Accept and reinstall this plugin').click();
  await expect(review(page).locator('.modal-title')).toHaveText(`${b.name} (2 of 2)`);
  // Until the last answer nothing is uninstalled.
  for (const r of [a, b, same]) expect(exists(stray(r)), `${r.name} was touched before the last answer`).toBe(true);
  await expect(review(page)).toBeVisible();
  await button(review(page), 'Uninstall instead').click();

  const log = await progressDone(page, 240_000);
  expect(log).toContain(`Removed (privacy disclosure not accepted): ${b.name}`);
  await expect(page.locator('#pluginsProgressPopup .modal-title')).toHaveText(/^Reinstall All Plugins — complete \(.*, 1 removed\)$/);
  expect(a.installedHead(), log).toBe(tip);
  expect(privacyRecord(a.name)?.privacy).toEqual(blockB);
  expect(b.installed()).toBe(false);
  expect(same.installed()).toBe(true);
  expect(exists(stray(same)), `${same.name} was not reinstalled`).toBe(false);
  expect(settingInFile('pluginReinstallNeededAfterOS') ?? '', 'fppd goes on asking for a reinstall').toBe('');
});

test('a plugin whose repository cannot be reached is left installed by Reinstall and by Reinstall All', async ({ page, request, baseURL }) => {
  test.setTimeout(300_000);
  const why = 'the repository could not be found; it may have moved, been renamed, or been made private';
  const gone = newRepo('fpp-tests-ri-gone');
  const fine = newRepo('fpp-tests-ri-fine');
  await installAccepted(request, gone);
  await installAccepted(request, fine);
  for (const r of [gone, fine]) sh(`echo stray > ${stray(r)}`);
  sh(`mv ${gone.src}.git ${gone.src}.git.gone`);
  setSettingInFile('pluginReinstallNeededAfterOS', `${fine.name},${gone.name}`);
  await openInstalled(page, baseURL!, [gone.name, fine.name]);

  await reinstall(page, gone.name);
  await expect(growl(page, `Could not check ${gone.name} for changes: ${why}. Nothing was changed.`)).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('#pluginsProgressPopup')).toHaveCount(0);
  expect(exists(stray(gone))).toBe(true);

  await page.goto('/plugins.php?action=reinstallAll');
  await knows(page, [gone.name, fine.name]);
  await button(page.locator('#reinstallAllPluginsDialog'), 'Reinstall All').click();
  const log = await progressDone(page, 240_000);
  expect(log).toContain(`Left installed as they are (could not be checked for changes):\n  ${gone.name} — ${why}`);
  expect(log).toContain(`Left installed as they were (could not be checked): ${gone.name}`);
  await expect(page.locator('#pluginsProgressPopup .modal-title')).toHaveText(/, 1 not checked\)$/);
  expect(exists(stray(gone)), 'the plugin that could not be checked was uninstalled').toBe(true);
  // The control: the other one was reinstalled.
  expect(fine.installed(), log).toBe(true);
  expect(exists(stray(fine))).toBe(false);
  // It still waits for its reinstall, so the player goes on saying so.
  expect(settingInFile('pluginReinstallNeededAfterOS')).toBe(gone.name);
});
