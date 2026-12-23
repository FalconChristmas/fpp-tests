import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { setSettingInFile, snapshotSettings } from './settings-file';

// On a desktop install (config.php: /etc/fpp/desktop exists) the machine's
// network and time belong to the desktop, so FPP hides its Network menu entry
// and the time settings on the Localization tab, except at the Developer UI
// level.  The tab's regional settings (holidays, date/time formats, units,
// latitude/longitude for sunrise and sunset) are FPP's own and show everywhere.

test.skip(!container, 'adds /etc/fpp/desktop and seeds the settings file inside the run-web.sh container');

const MARKER = '/etc/fpp/desktop';
let restoreSettings: () => void;
let hadMarker: boolean;
test.beforeEach(() => {
  restoreSettings = snapshotSettings();
  hadMarker = inPlayer('sh', '-c', `test -e ${MARKER} && echo yes || echo no`).trim() === 'yes';
});
test.afterEach(() => {
  restoreSettings();
  if (!hadMarker) inPlayer('rm', '-f', MARKER);
});

test('a desktop install hides the Network entry and time settings until the Developer UI level', async ({ page }) => {
  // Regression: cac4dbd5c.  The Network menu entry and the Settings tab for
  // time were hidden on every desktop install, whatever the UI level, so
  // the Developer level (3) could not reach them either.
  // Then: the whole Localization tab was hidden below Developer, and with it
  // the regional settings a desktop needs -- latitude/longitude for sunrise
  // and sunset schedules could only be set in the setup wizard.  Fix:
  // "fix(macos): close platform gaps in outputs, audio, fonts and the UI" in fpp.
  const network = page.locator('a.dropdown-item[href="networkconfig.php"]');
  const localization = page.locator('#settings-localization-tab');
  const look = async (level: string) => {
    setSettingInFile('uiLevel', level);
    await page.goto(`/settings.php?level=${level}&tab=Localization`);
    await page.locator('#settingsManagerTabs').waitFor({ state: 'visible', timeout: 15_000 });
    await page.locator('#Latitude').waitFor({ state: 'attached', timeout: 15_000 });
  };
  const ntp = page.locator('#ntpServer');
  const latitude = page.locator('#Latitude');

  // The control: not a desktop, everything is there at a low level.
  inPlayer('rm', '-f', MARKER);
  await look('1');
  await expect(network).toHaveCount(1);
  await expect(localization).toHaveCount(1);
  await expect(ntp).toHaveCount(1);
  await expect(latitude).toHaveCount(1);

  inPlayer('sh', '-c', `touch ${MARKER}`);
  await look('2');
  await expect(network, 'desktop, Advanced+').toHaveCount(0);
  await expect(localization, 'desktop: the tab, for its regional settings').toHaveCount(1);
  await expect(latitude, 'desktop: latitude for sunrise/sunset').toHaveCount(1);
  await expect(ntp, 'desktop, Advanced+: no time settings').toHaveCount(0);
  await look('3');
  await expect(network, 'desktop, Developer').toHaveCount(1);
  await expect(localization).toHaveCount(1);
  await expect(ntp, 'desktop, Developer: time settings').toHaveCount(1);
});
