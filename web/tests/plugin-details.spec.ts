import { test, expect } from './fixtures';
import { container } from './container';
import { PluginRepo, sh } from './plugin-backfill';
import { privacyRecord, restoreState, saveState } from './plugin-repo';
import { infoURL } from './plugins-page';
import { setSettingInFile, snapshotSettings } from './settings-file';
import { blockA, button, fppMajor, knows, openDetail, openInstalled, progressDone, skipPluginNotice } from './plugin-page-flow';

// A plugin's details dialog, where most users decide whether to install it:
// what it warns of, what its install button then says and does, and where it
// says the plugin comes from.  (The cards: plugin-manager-list.spec.ts and
// plugin-manager-views.spec.ts.)

test.skip(!container, 'serves the plugin list to the run-web.sh container');

const repos: PluginRepo[] = [];
let restoreSettings: () => void;
let restoreNotice: () => Promise<void>;
test.beforeEach(async ({ request }) => {
  saveState();
  restoreSettings = snapshotSettings();
  restoreNotice = await skipPluginNotice(request);
});
test.afterEach(async () => {
  const names = repos.map((r) => r.name);
  for (const r of repos.splice(0)) r.remove();
  restoreState(names);
  await restoreNotice();
  restoreSettings();
});

const plugin = (name: string, versions: Record<string, unknown>[], extra: Record<string, unknown> = {}): any => ({
  name, repoName: name, description: 'fpp-tests plugin', srcURL: `https://github.com/fpp-tests/${name}.git`,
  versions, privacy: blockA, ...extra,
});
const NOT_UPDATED = 'This plugin has not been updated to work with your version of FPP';
const NO_VERSION = 'No version is compatible with your FPP version/platform.';
const TOO_SMALL = 'Not enough RAM/CPU.';

test('the details say when a plugin is not made for this FPP or this device, and offer an install to match', async ({ page, request, baseURL }) => {
  const major = await fppMajor(request);
  const now = { minFPPVersion: `${major}.0`, maxFPPVersion: '0', branch: 'master' };
  const cases = [
    { p: plugin('fpp-tests-det-fits', [now]), says: '', offers: 'Install' },
    { p: plugin('fpp-tests-det-older', [{ ...now, minFPPVersion: `${major - 1}.0` }]),
      says: `${NOT_UPDATED} (${major}). You can still install it, but it may not work correctly.`, offers: 'Install anyway' },
    { p: plugin('fpp-tests-det-other', [{ ...now, platforms: ['fpp-tests-platform'] }]), says: NO_VERSION, offers: '' },
    { p: plugin('fpp-tests-det-big', [now], { minMemoryMB: 99999999 }),
      says: `${TOO_SMALL} This plugin needs 99999999 MB RAM`, offers: 'Install anyway' },
  ];
  await openInstalled(page, baseURL!, [], cases.map((c) => c.p));
  await knows(page, cases.map((c) => c.p.repoName));
  for (const { p, says, offers } of cases) {
    const dialog = await openDetail(page, p.repoName);
    await expect(dialog.locator('.modal-title')).toContainText(p.name);
    if (says) await expect(dialog, p.name).toContainText(says);
    for (const other of [NOT_UPDATED, NO_VERSION, TOO_SMALL].filter((t) => !says.startsWith(t))) {
      await expect(dialog, p.name).not.toContainText(other);
    }
    const labels = (await dialog.locator('.modal-footer button').allInnerTexts()).map((t) => t.trim());
    expect(labels, p.name).toEqual(offers ? [offers, 'Close'] : ['Close']);
    await button(dialog, 'Close').click();
    await expect(dialog).toBeHidden();
  }
});

test('a plugin not updated for this FPP installs from its details, with the disclosure they showed', async ({ page, request, baseURL }) => {
  test.setTimeout(240_000);
  const repo = new PluginRepo('fpp-tests-det-install');
  repos.push(repo);
  const major = await fppMajor(request);
  const info = { versions: [{ minFPPVersion: `${major - 1}.0`, maxFPPVersion: '0', branch: 'stable' }], privacy: blockA };
  const head = repo.init(info);
  // The branch it names is not the one git takes when given none, which is ahead.
  sh(`git -C ${repo.src} push -q origin master:stable`);
  repo.commit('not for a player yet');
  await openInstalled(page, baseURL!, [], [repo.info(info)]);
  await knows(page, [repo.name]);
  const dialog = await openDetail(page, repo.name);
  await expect(dialog).toContainText('Disclosed by the author');
  expect(repo.installed()).toBe(false);
  await button(dialog, 'Install anyway').click();
  const log = await progressDone(page);
  await expect(dialog).toBeHidden();
  await expect(page.locator('#confirmInstallDialog')).toHaveCount(0);
  expect(repo.installedHead(), log).toBe(head);
  expect(privacyRecord(repo.name)?.privacy).toEqual(blockA);
});

test('a plugin loaded from a URL is said to be for developers and not scanned; a listed one is not', async ({ page, request, baseURL }) => {
  const now = { minFPPVersion: `${await fppMajor(request)}.0`, maxFPPVersion: '0', branch: 'master' };
  const pasted = plugin('fpp-tests-det-pasted', [now]);
  const listed = plugin('fpp-tests-det-listed', [now]);
  setSettingInFile('uiLevel', '3');
  await openInstalled(page, baseURL!, [], [listed]);
  await page.route(infoURL(pasted.repoName), (route) => route.fulfill({
    headers: { 'Access-Control-Allow-Origin': '*' }, json: pasted,
  }));
  await knows(page, [listed.repoName]);
  await page.locator('#pluginInput').fill(infoURL(pasted.repoName));
  await knows(page, [pasted.repoName]);

  let dialog = await openDetail(page, pasted.repoName);
  await expect(dialog).toContainText('Installing a plugin from a URL is intended for plugin developers');
  await expect(dialog).toContainText('It runs whatever code is found at that URL as root');
  await expect(dialog).toContainText('loaded from a URL, so not scanned for the plugin list');
  await expect(button(dialog, 'Install anyway')).toBeVisible();
  await button(dialog, 'Close').click();
  await expect(dialog).toBeHidden();

  dialog = await openDetail(page, listed.repoName);
  await expect(button(dialog, 'Install')).toBeVisible();
  await expect(dialog).not.toContainText('Installing a plugin from a URL');
  await expect(dialog).not.toContainText('not scanned');
});
