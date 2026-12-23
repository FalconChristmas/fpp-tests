import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container, fpp11, FPP11_ONLY, inPlayer } from './container';
import { setSettingInFile, snapshotSettings } from './settings-file';

// FPP as a desktop app (the Mac's here; the Windows app shares the rule) has no
// GPIO pins, no OS image and, run from the app, no git: the menu's GPIO Inputs,
// the About page's upgrade cards and the reset areas for the device's own
// accounts and PipeWire are left out.  The control is the container's own
// platform, where all are there.
//
// Fix: "feat(windows): the Windows half of the desktop platform gaps" in fpp.

test.skip(!container, 'sets the platform in /etc/fpp/platform inside the run-web.sh container');
test.skip(!fpp11, FPP11_ONLY);

const PLATFORM = '/etc/fpp/platform';
// config.php calls any platform its list doesn't know "Docker" while this is there.
const MARKER = '/etc/fpp/container';
const ASIDE = '/etc/fpp/container.fpp-tests';
let savedPlatform = '';
let restoreSettings: () => void;
test.beforeEach(() => {
  restoreSettings = snapshotSettings();
  savedPlatform = inPlayer('sh', '-c', `cat ${PLATFORM} 2>/dev/null || true`);
});
test.afterEach(() => {
  restoreSettings();
  inPlayer('sh', '-c', savedPlatform ? `printf '%s' '${savedPlatform.trim()}' > ${PLATFORM}` : `rm -f ${PLATFORM}`);
  inPlayer('sh', '-c', `if [ -e ${ASIDE} ]; then mv ${ASIDE} ${MARKER}; fi`);
});

async function look(page: Page) {
  await page.goto('/about.php');
  await page.locator('#osCard').waitFor({ state: 'attached', timeout: 15_000 });
  const osCard = await page.locator('#osCard').isVisible();
  const gpio = await page.locator('a.dropdown-item[href="gpio.php"]').count();
  const plugins = await page.locator('a.dropdown-item[href="plugins.php"]').count();
  await page.goto('/settings.php?tab=System');
  await page.locator('#rc_logs').waitFor({ state: 'attached', timeout: 15_000 });
  const accounts = await page.locator('#rc_user').count();
  const pipewire = await page.locator('#rc_audiobackend').count();
  return { osCard, gpio, plugins, accounts, pipewire };
}

test('a desktop has no GPIO Inputs, OS upgrade or device-only reset areas', async ({ page }) => {
  setSettingInFile('uiLevel', '1');
  expect(await look(page), 'the control').toEqual({ osCard: true, gpio: 1, plugins: 1, accounts: 1, pipewire: 1 });

  inPlayer('sh', '-c', `printf MacOS > ${PLATFORM} && mv ${MARKER} ${ASIDE}`);
  expect(await look(page)).toEqual({ osCard: false, gpio: 0, plugins: 1, accounts: 0, pipewire: 0 });
});
