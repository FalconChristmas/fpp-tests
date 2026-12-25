import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container } from './container';
import { PluginRepo, historyOf, installPlugin, uninstallPlugin } from './plugin-backfill';
import { privacyRecord, restoreState, saveState } from './plugin-repo';
import { snapshotSettings } from './settings-file';
import { ListedPlugins } from './listed-plugins';
import { blockA, blockB, button, fppMajor, growl, installAccepted, knows, openDetail, openInstalled, progressDone, skipPluginNotice } from './plugin-page-flow';

// A plugin that needs another plugin the install dialog did not show, because
// the repository declares it and the plugin list's copy does not: nothing is
// installed until its disclosure has been seen too.  And a Reinstall of a
// plugin whose needed plugin has since been removed brings that one back.
// (Dependencies found, skipped and failing: plugin-dependency-plugins.spec.ts.)

test.skip(!container, 'installs plugins from repositories inside the run-web.sh container');

const repos: PluginRepo[] = [];
function newRepo(name: string): PluginRepo {
  const r = new PluginRepo(name);
  repos.push(r);
  return r;
}

let restoreSettings: () => void;
let restoreNotice: () => Promise<void>;
let list: ListedPlugins | undefined;
test.beforeEach(async ({ request }) => {
  saveState();
  restoreSettings = snapshotSettings();
  restoreNotice = await skipPluginNotice(request);
});
test.afterEach(async () => {
  list?.stop();
  list = undefined;
  const names = repos.map((r) => r.name);
  for (const r of repos.splice(0)) r.remove();
  restoreState(names);
  await restoreNotice();
  restoreSettings();
});

// $owner's repository declares that it needs $needed, which discloses B and
// is on the plugin list.
function ownerAndNeeded(owner: PluginRepo, needed: PluginRepo) {
  needed.init({ privacy: blockB });
  owner.init({ privacy: blockA, dependencies: { plugins: [needed.name] } });
  list = new ListedPlugins({ [needed.name]: needed.info({ privacy: blockB }) });
  list.start();
}

test('an install that turns out to need a plugin that was not shown asks about that one first', async ({ page, request, baseURL }) => {
  test.setTimeout(240_000);
  const owner = newRepo('fpp-tests-unseen-owner');
  const needed = newRepo('fpp-tests-unseen-needed');
  ownerAndNeeded(owner, needed);
  const versions = [{ minFPPVersion: `${await fppMajor(request)}.0`, maxFPPVersion: '0', branch: 'master' }];
  // The listed copy says nothing of the plugin it needs.
  await openInstalled(page, baseURL!, [], [
    owner.info({ versions, privacy: blockA }), needed.info({ versions, privacy: blockB }),
  ]);
  await knows(page, [owner.name, needed.name]);

  const install = async (p: Page) => {
    await p.locator(`[id="row-${owner.name}"] [data-plugin-action="install"]`).first().click();
    await button(p.locator('#confirmInstallDialog'), 'Install').click();
    const review = p.locator('#confirmInstallChangedDialog');
    await expect(review).toBeVisible({ timeout: 120_000 });
    return review;
  };
  let review = await install(page);
  await expect(review.locator('.modal-title')).toHaveText(`Review the privacy disclosure of ${needed.name}`);
  await expect(review).toContainText(
    `${needed.name} is needed by ${owner.name} and was not shown before. Nothing has been installed yet.`);
  await expect(review).toContainText('stats.fpp-tests.invalid');
  expect([owner.installed(), needed.installed()]).toEqual([false, false]);
  await button(review, 'Cancel').click();
  await expect(growl(page, 'Install cancelled. Nothing was installed.')).toBeVisible();
  expect([owner.installed(), needed.installed()], 'Cancel left a plugin behind').toEqual([false, false]);

  review = await install(page);
  await button(review, 'Accept and install').click();
  const log = await progressDone(page);
  expect([owner.installed(), needed.installed()], log).toEqual([true, true]);
  expect(privacyRecord(owner.name)?.privacy).toEqual(blockA);
  expect(privacyRecord(needed.name)?.privacy).toEqual(blockB);
});

test('the API refuses such an install, names the plugin that was not accepted and leaves nothing', async ({ request }) => {
  const owner = newRepo('fpp-tests-unseen-apiowner');
  const needed = newRepo('fpp-tests-unseen-apineeded');
  ownerAndNeeded(owner, needed);
  const body = owner.info({ privacyAccepted: blockA });
  const refused = await installPlugin(request, { ...body, dependencyPrivacyAccepted: {} });
  expect(refused).toMatchObject({
    Status: 'Error', Code: 'PrivacyMismatch', reason: 'notAccepted', privacyChanged: true, plugin: needed.name, pending: blockB,
  });
  expect(refused.Message).toBe(`'${owner.name}' depends on '${needed.name}', whose privacy disclosure was not accepted. ` +
    'Review it on the Plugins page and install again.');
  expect([owner.installed(), needed.installed()]).toEqual([false, false]);
  expect(historyOf(owner.name).pop()).toMatchObject({ action: 'install', failed: 'dependencies' });
  // The control: with it accepted, both go in.
  const ok = await installPlugin(request, { ...body, dependencyPrivacyAccepted: { [needed.name]: blockB } });
  expect(ok.Status, JSON.stringify(ok)).toBe('OK');
  expect([owner.installed(), needed.installed()]).toEqual([true, true]);
  expect(historyOf(needed.name).pop()).toMatchObject({ action: 'install', dependency: true });
});

test('Reinstall brings back a plugin it needs that was uninstalled since', async ({ page, request, baseURL }) => {
  test.setTimeout(240_000);
  const owner = newRepo('fpp-tests-unseen-riowner');
  const needed = newRepo('fpp-tests-unseen-rineeded');
  await installAccepted(request, needed, blockB);
  await installAccepted(request, owner, blockA, { dependencies: { plugins: [needed.name] } });
  expect((await uninstallPlugin(request, needed.name)).Status).toBe('OK');
  expect(needed.installed()).toBe(false);
  list = new ListedPlugins({ [needed.name]: needed.info({ privacy: blockB }) });
  list.start();

  await openInstalled(page, baseURL!, [owner.name, needed.name], [needed.info({ privacy: blockB })]);
  await button(await openDetail(page, owner.name), 'Reinstall').click();
  await button(page.locator('#reinstallPluginDialog'), 'Reinstall').click();
  const log = await progressDone(page);
  expect(log).toContain('===== Reinstall complete: 1 of 1 plugin(s) reinstalled successfully =====');
  expect([owner.installed(), needed.installed()], log).toEqual([true, true]);
  expect(privacyRecord(needed.name)?.privacy).toEqual(blockB);
});
