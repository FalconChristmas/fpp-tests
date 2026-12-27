import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container } from './container';
import { PluginRepo, sh } from './plugin-backfill';
import { privacyRecord, restoreState, saveState } from './plugin-repo';
import { blockA, blockB, button, growl, installAccepted, openInstalled, progressDone } from './plugin-page-flow';

// Update All with updates that change what a plugin discloses about privacy:
// each is asked about before any update runs, and one that is not accepted
// stays at the version whose disclosure was.  And an update that did not land
// is not counted among those that did.  (The single Update's question is
// plugin-page-install-privacy.spec.ts's, Update All's report of a failed
// script plugins-page.spec.ts's.)  The receiving end is the commit each
// plugin's directory is at.

test.skip(!container, 'installs plugins from repositories inside the run-web.sh container');

const repos: PluginRepo[] = [];
function newRepo(name: string): PluginRepo {
  const r = new PluginRepo(name);
  repos.push(r);
  return r;
}

test.beforeEach(() => saveState());
test.afterEach(() => {
  const names = repos.map((r) => r.name);
  for (const r of repos.splice(0)) r.remove();
  restoreState(names);
});

// The Updates tab's Check for Updates, then the Update All it brings up, as
// far as its confirmation.
async function updateAll(page: Page) {
  await page.locator('#pluginTopTabs .nav-link[data-top-tab="updates"]').click();
  await expect(page.locator('#checkAllUpdatesBtn')).toBeEnabled({ timeout: 90_000 });
  await page.locator('#checkAllUpdatesBtn').click();
  await expect(growl(page, /Checked \d+ plugin/)).toBeVisible({ timeout: 90_000 });
  await page.locator('#updateAllBtn').click();
  const confirm = page.locator('#updateAllPluginsDialog');
  await expect(confirm).toBeVisible({ timeout: 90_000 });
  return confirm;
}
const review = (page: Page) => page.locator('#confirmUpgradeDialog');
const intro = (page: Page) => page.locator('#privacyReviewIntroDialog');

test('Update All asks about each changed disclosure first, updates the accepted and leaves the refused', async ({ page, request, baseURL }) => {
  test.setTimeout(300_000);
  const yes = newRepo('fpp-tests-upall-a');
  const no = newRepo('fpp-tests-upall-b');
  const plain = newRepo('fpp-tests-upall-c');
  const oldOther = { ...blockA, other: 'Shows a donation link.' };
  const newOther = { ...blockA, other: 'Stops after 30 days without a subscription.' };
  const was: Record<string, string> = {};
  was.yes = await installAccepted(request, yes, blockA);
  was.no = await installAccepted(request, no, oldOther);
  was.plain = await installAccepted(request, plain, blockA);
  const now = {
    yes: yes.setInfo({ privacy: blockB }, 'changed'),
    no: no.setInfo({ privacy: newOther }, 'changed'),
    plain: plain.commit('v2', { 'v.txt': '2\n' }),
  };
  await openInstalled(page, baseURL!, [yes.name, no.name, plain.name]);

  const confirm = await updateAll(page);
  await expect(confirm).toContainText('Update the 3 plugin(s) with an available update, one at a time?');
  await expect(confirm.locator('.fpp-inline-warn')).toContainText('2 of them changed their privacy disclosure');
  await expect(confirm.locator('.fpp-inline-warn b')).toHaveText(`${yes.name}, ${no.name}`);
  await button(confirm, 'Update All').click();

  await expect(intro(page)).toBeVisible({ timeout: 30_000 });
  await expect(intro(page).locator('.modal-title')).toHaveText('Update All: review 2 privacy disclosures');
  await expect(intro(page).locator('ol li')).toHaveText([yes.name, no.name]);
  await expect(intro(page)).toContainText('The other 1 update without asking.');
  await button(intro(page), 'Start').click();

  await expect(review(page).locator('.modal-title')).toHaveText(`${yes.name} (1 of 2)`);
  await expect(review(page)).toContainText('stats.fpp-tests.invalid');
  await button(review(page), 'Accept changes and update').click();
  await expect(review(page).locator('.modal-title')).toHaveText(`${no.name} (2 of 2)`);
  // Only what the author wrote under "other" changed: both texts are shown.
  await expect(review(page).locator('li', { hasText: 'Other:' }).first()).toHaveText(
    `Other: was ${oldOther.other}, now ${newOther.other}`);
  // Nothing is updated before the last answer.
  expect(yes.installedHead()).toBe(was.yes);
  expect(plain.installedHead()).toBe(was.plain);
  await button(review(page), 'Cancel').click();

  const log = await progressDone(page);
  expect(log).toContain(`Skipped, left at the current version (privacy disclosure not accepted): ${no.name}`);
  expect(log).toContain('===== Update complete: 2 of 2 plugin(s) updated successfully =====');
  expect(log).toContain(`Skipped (privacy disclosure not accepted, left at the current version): ${no.name}`);
  expect(yes.installedHead(), log).toBe(now.yes);
  expect(plain.installedHead(), log).toBe(now.plain);
  expect(no.installedHead(), 'the refused update was installed').toBe(was.no);
  expect(privacyRecord(yes.name)?.privacy).toEqual(blockB);
  expect(privacyRecord(no.name)?.privacy).toEqual(oldOther);
});

test("Cancel on Update All's review changes nothing, not even the plugins it would not have asked about", async ({ page, request, baseURL }) => {
  test.setTimeout(240_000);
  const a = newRepo('fpp-tests-upcan-a');
  const b = newRepo('fpp-tests-upcan-b');
  const plain = newRepo('fpp-tests-upcan-c');
  const was: string[] = [];
  for (const r of [a, b, plain]) was.push(await installAccepted(request, r, blockA));
  a.setInfo({ privacy: blockB }, 'changed');
  b.setInfo({ privacy: blockB }, 'changed');
  plain.commit('v2', { 'v.txt': '2\n' });
  await openInstalled(page, baseURL!, [a.name, b.name, plain.name]);

  await button(await updateAll(page), 'Update All').click();
  await expect(intro(page)).toBeVisible({ timeout: 30_000 });
  await button(intro(page), 'Cancel').click();
  await expect(growl(page, 'Update All cancelled. Nothing was changed.')).toBeVisible();
  await expect(page.locator('#pluginsProgressPopup')).toHaveCount(0);
  expect([a, b, plain].map((r) => r.installedHead())).toEqual(was);
});

test('Update All with one update, refused, says there is nothing to update and leaves the plugin', async ({ page, request, baseURL }) => {
  test.setTimeout(180_000);
  const repo = newRepo('fpp-tests-upone');
  const was = await installAccepted(request, repo, blockA);
  repo.setInfo({ privacy: blockB }, 'changed');
  await openInstalled(page, baseURL!, [repo.name]);

  const confirm = await updateAll(page);
  await expect(confirm.locator('.fpp-inline-warn')).toContainText('1 of them changed its privacy disclosure');
  await button(confirm, 'Update All').click();
  // One question: no introduction to a series of them.
  await expect(review(page)).toBeVisible({ timeout: 30_000 });
  await expect(intro(page)).toHaveCount(0);
  await expect(review(page).locator('.modal-title')).toHaveText(`This update changes the privacy disclosure of ${repo.name}`);
  await expect(review(page)).toContainText('Cancel skips this plugin and leaves it at its current version.');
  await button(review(page), 'Cancel').click();
  const log = await progressDone(page);
  expect(log).toContain(`Skipped, left at the current version (privacy disclosure not accepted): ${repo.name}`);
  expect(log).toContain('Nothing to update.');
  expect(repo.installedHead()).toBe(was);
  expect(privacyRecord(repo.name)?.privacy).toEqual(blockA);
});

test('Update All counts an update git could not apply as not done, and names it', async ({ page, request, baseURL }) => {
  test.setTimeout(180_000);
  const stuck = newRepo('fpp-tests-upall-stuck');
  const fine = newRepo('fpp-tests-upall-fine');
  const was = await installAccepted(request, stuck);
  await installAccepted(request, fine);
  stuck.commit('v2', { 'v.txt': '2\n' });
  const now = fine.commit('v2', { 'v.txt': '2\n' });
  await openInstalled(page, baseURL!, [stuck.name, fine.name]);
  const confirm = await updateAll(page);
  // What a power cut in the middle of an update leaves behind.
  sh(`touch ${stuck.dir}/.git/index.lock`);
  await button(confirm, 'Update All').click();

  const log = await progressDone(page);
  expect(log).toContain('===== Update complete: 1 of 2 plugin(s) updated successfully =====');
  expect(log).toContain(`Still reporting an available update (may have failed): ${stuck.name}\n`);
  await expect(page.locator('#pluginsProgressPopup .modal-title')).toHaveText('Update All — 1 with problems, 1 of 2 ok');
  await expect(growl(page, '1 plugin(s) may not have updated')).toBeVisible();
  expect(stuck.installedHead()).toBe(was);
  expect(fine.installedHead(), log).toBe(now);
});
