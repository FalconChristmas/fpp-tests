import { expect } from './fixtures';
import type { Locator, Page } from '@playwright/test';
import { PluginRepo, installPlugin } from './plugin-backfill';
import { routePluginsPage } from './plugins-page';

// Steps the Plugins page specs share: a plugin installed with its privacy
// disclosure accepted, the page open with it, and what the page's dialogs,
// progress log and notices say.

// Two disclosures that differ in what they send.
export const blockA = {
  summary: 'Plays a tune.', sends: [], collects: [], sensors: [], remoteAccess: 'none',
  systemChanges: [], closedCode: false, other: 'none',
};
export const blockB = { ...blockA, sends: [{ what: 'play counts', to: 'stats.fpp-tests.invalid', when: 'always' }] };

// The FPP major version the player runs.
export async function fppMajor(request: any): Promise<number> {
  return Number(String((await (await request.get('/api/system/info')).json()).Version).split('.')[0]);
}

// Marks the one-time "About plugins" notice (plugin-list-ui.spec.ts's) as
// seen; the returned function puts back what was there.
export async function skipPluginNotice(request: any): Promise<() => Promise<void>> {
  const before = String((await (await request.get('/api/settings/pluginNoticeAcknowledged')).json()).value ?? '');
  await request.put('/api/settings/pluginNoticeAcknowledged', { data: String(await fppMajor(request)) });
  return async () => { await request.put('/api/settings/pluginNoticeAcknowledged', { data: before }); };
}

// Installs $repo with the disclosure $privacy accepted (undefined: it has
// none), $info on top of its pluginInfo.json; the commit installed.
export async function installAccepted(request: any, repo: PluginRepo, privacy?: Record<string, unknown>,
  info: Record<string, unknown> = {}, files: Record<string, string> = {}): Promise<string> {
  const all = privacy ? { privacy, ...info } : info;
  repo.init(all, files);
  const r = await installPlugin(request, repo.info({ ...all, privacyAccepted: privacy ?? null }));
  expect(r.Status, JSON.stringify(r)).toBe('OK');
  // An update check drops its answer for a plugin when the recorded one is as
  // new, and the install records "no update" stamped with its second: a check
  // in that same second would leave the install's answer standing.
  await new Promise((res) => setTimeout(res, 1_100));
  return repo.installedHead();
}

// The Plugins page with $listed as its plugin list, once it knows about the
// plugins named in $installed, on its Installed tab.
export async function openInstalled(page: Page, baseURL: string, installed: string[],
  listed: Record<string, unknown>[] = [], url = '/plugins.php') {
  await routePluginsPage(page, baseURL, listed);
  await page.goto(url);
  await knows(page, installed);
}

// Waits until the page has read the pluginInfo.json of all of $names.
export async function knows(page: Page, names: string[]) {
  await page.waitForFunction((all) => {
    const infos = (window as any).pluginInfos || [];
    return all.every((n) => infos.some((d: any) => d && d.repoName === n));
  }, names);
}

export async function openDetail(page: Page, name: string): Promise<Locator> {
  await page.evaluate((n) => (window as any).ShowPluginDetail(n), name);
  const dialog = page.locator('#pluginDetailDialog');
  await expect(dialog).toBeVisible();
  return dialog;
}

// A dialog's footer button with exactly this text.
export function button(dialog: Locator, text: string): Locator {
  return dialog.locator('.modal-footer button').filter({ hasText: new RegExp(`^\\s*${text}\\s*$`) });
}

export function growl(page: Page, text: string | RegExp): Locator {
  return page.locator('.jGrowl-message', { hasText: text });
}

// Waits until the progress dialog's work is done (its button turns from
// "Please Wait" to "Close"); its log.
export async function progressDone(page: Page, timeout = 180_000): Promise<string> {
  await expect(page.locator('#pluginsProgressPopupCloseButton')).toHaveText('Close', { timeout });
  return page.locator('#pluginsProgressPopupText').inputValue();
}
