import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container } from './container';
import { cleanupPipeWire, commandLog, fakeThermalZones, standInAt } from './pw-helpers';
import { setSettingInFile, settingInFile, snapshotSettings } from './settings-file';

// The Fan Temperatures on the System settings tab: a player with a fan wired
// into a thermal zone (a Pi 5's cooler, a cape's fan) shows a temperature for
// each speed of it.  They come from sysfs, which the player here has no fans
// in, so php-fpm is given some (fakeThermalZones()).  fppinit, which writes
// them back (test_fppinit_boot_services.py), is a stand-in.

test.skip(!container, 'gives the run-web.sh container thermal zones and a stand-in fppinit');

let restoreSettings: () => void = () => {};
test.beforeEach(() => {
  restoreSettings = snapshotSettings();
  setSettingInFile('temperatureInF', '0');
  fakeThermalZones([
    { type: 'cpu-thermal',
      trip_point_0_type: 'critical', trip_point_0_temp: '110000',
      trip_point_1_type: 'active', trip_point_1_temp: '50000',
      trip_point_2_type: 'active', trip_point_2_temp: '60000',
      cdev0_trip_point: '2', 'cdev0/type': 'pwm-fan',
      cdev1_trip_point: '1', 'cdev1/type': 'pwm-fan',
      cdev2_trip_point: '0', 'cdev2/type': 'pwm-fan' },
    // Nothing but the processor's own throttling: no fan to set.
    { type: 'gpu-thermal', trip_point_0_type: 'active', trip_point_0_temp: '70000',
      cdev0_trip_point: '0', 'cdev0/type': 'cpufreq-cpu0' },
    { type: 'K16-Pro-thermal', trip_point_0_type: 'active', trip_point_0_temp: '40500',
      cdev0_trip_point: '0', 'cdev0/type': 'gpio-fan' },
  ]);
});
test.afterEach(() => {
  cleanupPipeWire();
  restoreSettings();
});

const thermalCalls = () => commandLog('fppinit').filter((c) => c.includes('Thermal'));
const CPU1 = '#FanTrip_cputhermal_1', CPU2 = '#FanTrip_cputhermal_2', CAPE = '#FanTrip_K16Prothermal_0';

async function openSystem(page: Page) {
  await page.goto('about:blank'); // so a second open loads the page again
  await page.goto('/settings.php#settings-system');
  await page.locator('#settingsManagerTabs').waitFor({ state: 'visible', timeout: 15_000 });
  await page.locator('#settings-system-tab').click();
  await expect(page.getByRole('heading', { name: 'Fan Temperatures' })).toBeVisible({ timeout: 15_000 });
}

test("each fan's speeds are listed with the temperatures they start at, and shutdown limits are not", async ({ page }) => {
  await openSystem(page);
  await expect(page.locator('input[id^="FanTrip_"]')).toHaveCount(3);
  await expect(page.locator(`${CPU1}Row`)).toContainText('Fan On (Speed 1) Temperature');
  await expect(page.locator(CPU1)).toHaveValue('50');
  await expect(page.locator(`${CPU2}Row`)).toContainText('Fan Speed 2 Temperature');
  await expect(page.locator(CPU2)).toHaveValue('60');
  await expect(page.locator(`${CAPE}Row`)).toContainText('Fan On Temperature');
  await expect(page.locator(CAPE)).toHaveValue('40.5');
  // Two fans, so each is named.
  const group = page.locator('.settingsGroupTable', { has: page.locator(CPU1) });
  await expect(group.locator('b')).toHaveText(['CPU', 'K16-Pro']);
});

test('a fan temperature typed in Fahrenheit is stored in Celsius and given to the fan', async ({ page }) => {
  setSettingInFile('temperatureInF', '1');
  standInAt('/opt/fpp/src/fppinit', 'exit 0\n');
  await openSystem(page);
  await expect(page.locator(CPU1)).toHaveValue('122');
  const saved = page.waitForResponse((r) => r.request().method() === 'PUT' && r.url().includes('/api/settings/FanTrip_cputhermal_1'));
  await page.locator(CPU1).fill('113');
  await page.locator(CPU1).press('Tab');
  expect((await saved).status()).toBe(200);
  expect(settingInFile('FanTrip_cputhermal_1')).toBe('45');
  expect(thermalCalls()).toEqual(['applyThermal']);
  // Read back, it is what was typed.
  await openSystem(page);
  await expect(page.locator(CPU1)).toHaveValue('113');
});

test('Reset to Defaults resets the fans after asking, and says when it could not', async ({ page }) => {
  standInAt('/opt/fpp/src/fppinit', 'exit 1\n');
  await openSystem(page);
  const reset = page.locator('input[type="button"][onclick="ResetFanTripsToDefaults();"]');
  page.once('dialog', (d) => d.dismiss());
  await reset.click();
  expect(thermalCalls(), 'reset without the answer being yes').toEqual([]);

  page.on('dialog', (d) => d.accept());
  await reset.click();
  await expect(page.locator('.modal.show')).toContainText('Failed to reset fan temperatures: Error resetting fan thermal trip points');
  expect(thermalCalls()).toEqual(['resetThermal']);

  standInAt('/opt/fpp/src/fppinit', 'exit 0\n');
  await openSystem(page);
  await page.evaluate(() => { (window as any).fppTestsBefore = true; });
  await reset.click();
  // It worked: the page loads again, to show the fans' own temperatures.
  await expect.poll(() => page.evaluate(() => (window as any).fppTestsBefore).catch(() => true)).toBeUndefined();
  expect(thermalCalls()).toEqual(['resetThermal', 'resetThermal']);
});
