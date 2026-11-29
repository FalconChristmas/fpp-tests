import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';

// F1 on a page opens help/<page>.php in the help dialog (page-help.spec.ts
// checks how).  This walks every page that has a help file of its own and no
// other spec opens: each one's F1 has to load that page's help, not another
// page's and not the "No help file exists" placeholder, so a page or help
// file renamed on one side only is caught.  Settings tabs have a help file
// each, picked from the tab showing; the Key Bindings dialog has its own.

const PAGES = [
  'about', 'backup', 'channelinputs', 'channeloutputs', 'commandPresets', 'filemanager', 'gpio',
  'multisync', 'networkconfig', 'outputprocessors', 'packages', 'pixeloverlaymodels', 'playlists',
  'plugins', 'proxies', 'recurringtasks', 'scheduler', 'system-stats', 'testing', 'troubleshooting',
  'variables', 'vban-config', 'virtualdisplaywrapper', 'virtualdisplaywrapper3d',
];
// With no HTTP virtual display configured the virtual display pages' stream
// answers 503 (virtualdisplay-width.spec.ts).
test.use({ allowFailedRequests: [/^GET \/api\/http-virtual-display\/ 503/] });

// Some tabs are shown only from a UI level up; the Developer tab from 3.
const SETTINGS_TABS = ['system', 'storage', 'services', 'privacy', 'output', 'localization', 'email', 'developer'];

test.beforeEach(async ({ request }) => {
  await request.put('/api/settings/uiLevel', { data: '3' });
});
test.afterEach(async ({ request }) => {
  await request.put('/api/settings/uiLevel', { data: '0' });
});

async function settle(page: Page) {
  await page.waitForFunction(() => document.readyState === 'complete' && typeof (window as any).DisplayHelp === 'function');
}

// Presses F1 and returns the help page it loaded, once its text is in the dialog.
async function f1(page: Page): Promise<string> {
  const loaded = page.waitForResponse((r) => /\/help\/[^?]*\.php/.test(new URL(r.url()).pathname));
  await page.keyboard.press('F1');
  const response = await loaded;
  expect(response.ok(), `${response.url()}: ${response.status()}`).toBe(true);
  const text = page.locator('#helpDialog.show #helpDialogText');
  await expect(text).toBeVisible();
  await expect(text.locator('h2, h3').first()).toBeVisible();
  await expect(text).not.toContainText('No help file exists for this page yet');
  return new URL(response.url()).pathname;
}

for (const name of PAGES) {
  test(`F1 on ${name}.php shows its own help`, async ({ page }) => {
    // The test player has no virtualdisplaymap.
    test.fail(name === 'virtualdisplaywrapper3d',
      'with no virtualdisplaymap the 3D page prints "previewWidth: ," and its script dies (FUTURE.md)');
    await page.goto(`/${name}.php`);
    await settle(page);
    expect(await f1(page)).toBe(`/help/${name}.php`);
  });
}

for (const tab of SETTINGS_TABS) {
  test(`F1 on the ${tab} settings tab shows that tab's help`, async ({ page }) => {
    await page.goto(`/settings.php#settings-${tab}`);
    await settle(page);
    await expect(page.locator(`#settings-${tab}-tab`)).toHaveClass(/active/);
    expect(await f1(page)).toBe(`/help/settings-${tab}.php`);
  });
}

test('F1 with the Key Bindings dialog open shows the key bindings help', async ({ page }) => {
  await page.goto('/settings.php#settings-ui');
  await settle(page);
  await page.locator('#keyBindingsOpenBtn').click();
  await expect(page.locator('#keyBindingsDlg')).toBeVisible();
  expect(await f1(page)).toBe('/help/keybindings.php');
  // Raised above the dialog it was opened from (just after it opens), so it
  // can be read.
  await expect.poll(() => page.evaluate(() =>
    Number(getComputedStyle(document.getElementById('helpDialog')!).zIndex) -
    Number(getComputedStyle(document.getElementById('keyBindingsDlg')!).zIndex))).toBeGreaterThan(0);
});

test('the Variables help sends you to the MQTT settings tab', async ({ page }) => {
  // help/variables.php links to MQTT Settings for broker setup; the MQTT
  // settings are a tab of settings.php, and settings-mqtt.php on its own is
  // only that tab's content.
  test.fail(true, 'the link opens settings-mqtt.php on its own, not the tab (FUTURE.md)');
  await page.goto('/variables.php');
  await settle(page);
  await f1(page);
  await page.locator('#helpDialogText a', { hasText: 'MQTT Settings' }).click();
  await page.waitForLoadState('load');
  expect(new URL(page.url()).pathname).toBe('/settings.php');
  await expect(page.locator('#settings-mqtt-tab')).toHaveClass(/active/);
});
