import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container } from './container';
import { PluginRepo, clonePlugin, routePluginList, clearPluginSourceSettings } from './plugin-backfill';
import { fppMajor, skipPluginNotice } from './plugin-page-flow';
import { routePluginsPage } from './plugins-page';

// Installing, updating or removing a plugin while FPP plays: the plugin page says so
// first.  The plugin comes from a git repository inside the player; what FPP
// is doing is set in the status the page is served.

test.skip(!container, 'installs plugins from repositories inside the run-web.sh container');

const repos: PluginRepo[] = [];
test.afterEach(() => {
  for (const r of repos.splice(0)) r.remove();
  clearPluginSourceSettings();
});

type State = 'idle' | 'playlist' | 'media' | 'showInTestMode' | 'testOnly';
const SILENT: State[] = ['idle', 'testOnly'];
const STATUS: Record<State, object> = {
  idle: { status: 0, status_name: 'idle', media_playing: false },
  playlist: { status: 1, status_name: 'playing', media_playing: true },
  // Play Media, background music: fppd's status stays idle.
  media: { status: 0, status_name: 'playing media', media_playing: true },
  // Test mode replaces status_name, whatever else is going on.
  showInTestMode: { status: 1, status_name: 'testing', media_playing: true },
  testOnly: { status: 0, status_name: 'testing', media_playing: false },
};

async function openPage(page: Page, name: string, state: State, ownList = true) {
  await page.routeWebSocket('**/fppdws', (ws) => ws.close());
  await page.route('**/api/system/status*', async (route) => {
    const r = await route.fetch();
    const st = await r.json();
    await route.fulfill({ response: r, json: { ...st, fppd: 'running', ...STATUS[state] } });
  });
  if (ownList) await routePluginList(page);
  await page.goto('/plugins.php');
  await expect(page.locator(`[id="row-${name}"]`)).toBeAttached({ timeout: 20_000 });
  await page.waitForFunction((want) => String((window as any).lastStatusJSON?.status_name) === want, String((STATUS[state] as any).status_name));
}

async function openDetail(page: Page, name: string, state: State) {
  await openPage(page, name, state);
  await page.locator('#pluginTopTabs .nav-link[data-top-tab="installed"]').click();
  await page.locator(`[id="row-${name}"] .pluginTitle`).first().click();
  await expect(page.locator('#pluginDetailDialog')).toBeVisible();
}

const WARNING = /FPP is playing/;

test('updating a plugin while FPP plays asks first, and Cancel leaves it as it was', async ({ page }) => {
  // Feature: 890fe568f.  Update started at once whatever was playing.
  const repo = new PluginRepo('fpp-tests-play-up');
  repos.push(repo);
  repo.init();
  clonePlugin(repo);
  const upgrades: string[] = [];
  await page.route('**/api/plugin/*/upgrade*', async (route) => {
    upgrades.push(route.request().url());
    await route.fulfill({ status: 200, contentType: 'text/plain', body: 'done\n' });
  });
  const start = () => page.evaluate((p) => (window as any).UpgradePlugin(p), repo.name);

  await openDetail(page, repo.name, 'playlist');
  await page.locator('#pluginDetailDialog').getByRole('button', { name: 'Close' }).last().click();
  await expect(page.locator('#pluginDetailDialog')).toBeHidden();
  const ask = page.locator('#pluginPlayingDialog');
  await start();
  await expect(ask).toContainText(WARNING);
  await expect(ask).toContainText(repo.name);
  await expect(ask.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await ask.getByRole('button', { name: 'Cancel' }).click();
  await expect(ask).toBeHidden();
  expect(upgrades).toEqual([]);

  await start();
  await ask.getByRole('button', { name: 'Update anyway' }).click();
  await expect.poll(() => upgrades.length).toBe(1);
});

for (const action of ['Uninstall', 'Reinstall']) {
  test(`${action}'s confirmation says when FPP is playing, and not when it is idle`, async ({ page }) => {
    // Feature: 890fe568f.
    const repo = new PluginRepo(`fpp-tests-play-${action.toLowerCase()}`);
    repos.push(repo);
    repo.init();
    clonePlugin(repo);
    const dialog = page.locator(action === 'Uninstall' ? '#uninstallPluginDialog' : '#reinstallPluginDialog');
    for (const state of ['playlist', 'media', 'showInTestMode', 'testOnly', 'idle'] as State[]) {
      await page.unroute('**/api/system/status*');
      await openDetail(page, repo.name, state);
      await page.locator('#pluginDetailDialog').getByRole('button', { name: action, exact: true }).click();
      await expect(dialog).toBeVisible();
      await expect(dialog.getByText(WARNING)).toHaveCount(SILENT.includes(state) ? 0 : 1);
    }
  });
}

test('Update All, Uninstall All, Reinstall All and Install say when FPP is playing', async ({ page }) => {
  // Feature: 890fe568f.
  const repo = new PluginRepo('fpp-tests-play-all');
  repos.push(repo);
  repo.init();
  clonePlugin(repo);
  const dialogs: [string, string, unknown[]][] = [
    ['#updateAllPluginsDialog', 'UpdateAllConfirm', [[repo.name], []]],
    ['#uninstallAllPluginsDialog', 'ShowUninstallAllPluginsPopup', []],
    ['#reinstallAllPluginsDialog', 'ShowReinstallAllPluginsPopup', []],
    ['#confirmInstallDialog', 'ShowInstallDialog', [repo.name, 'master', '']],
  ];
  for (const state of ['media', 'idle'] as State[]) {
    for (const [id, open, args] of dialogs) {
      await page.unroute('**/api/system/status*');
      await openPage(page, repo.name, state);
      await page.evaluate(([f, a]) => (window as any)[f as string](...(a as unknown[])), [open, args]);
      await expect(page.locator(id)).toBeVisible();
      await expect(page.locator(id).getByText(WARNING), `${open}, ${state}`).toHaveCount(state === 'idle' ? 0 : 1);
    }
  }
});

test("Install on a plugin's details asks first while FPP plays, and Cancel installs nothing", async ({ page, request, baseURL }) => {
  // Feature: 890fe568f.
  const restore = await skipPluginNotice(request);
  try {
    const name = 'fpp-tests-play-install';
    const installs: string[] = [];
    await routePluginsPage(page, baseURL!, [{
      name: 'Play Install', repoName: name, author: 'fpp-tests', description: 'x', homeURL: '',
      srcURL: `https://github.com/fpp-tests/${name}.git`,
      versions: [{ minFPPVersion: `${await fppMajor(request)}.0`, maxFPPVersion: '0', branch: 'master', sha: '' }],
    }]);
    // After routePluginsPage(), whose catch-all would answer first.
    await page.route('**/api/plugin?stream=true', async (route) => {
      installs.push(route.request().method());
      await route.fulfill({ status: 200, contentType: 'text/plain', body: 'done\n' });
    });
    await openPage(page, name, 'media', false);
    const ask = page.locator('#pluginPlayingDialog');
    for (const answer of ['Cancel', 'Install anyway']) {
      await page.evaluate((n) => (window as any).ShowPluginDetail(n), name);
      const detail = page.locator('#pluginDetailDialog');
      await expect(detail).toBeVisible();
      await detail.locator('.modal-footer button').filter({ hasText: /^\s*Install/ }).click();
      await expect(ask).toContainText(WARNING);
      await expect(ask).toContainText('Play Install');
      expect(installs).toEqual([]);
      await ask.getByRole('button', { name: answer }).click();
      await expect(ask).toBeHidden();
    }
    await expect.poll(() => installs).toEqual(['POST']);

    // Idle, it installs straight away.
    await page.unroute('**/api/system/status*');
    await openPage(page, name, 'idle', false);
    await page.evaluate((n) => (window as any).ShowPluginDetail(n), name);
    await page.locator('#pluginDetailDialog .modal-footer button').filter({ hasText: /^\s*Install/ }).click();
    await expect.poll(() => installs).toEqual(['POST', 'POST']);
    await expect(ask).toBeHidden();
  } finally {
    await restore();
  }
});
