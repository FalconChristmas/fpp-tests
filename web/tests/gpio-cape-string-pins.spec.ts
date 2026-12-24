import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container, inPlayer } from './container';
import { MEDIA, putFile, setSettingInFile, snapshotSettings } from './settings-file';
import { keepingFile } from './privacy-helpers';

// The pins a cape drives its pixel strings with are not offered as GPIO
// inputs: an input saved on one takes the pin from the output, and that
// string goes dark.  gpio.php reads them from the cape's string configs
// (media/tmp/strings/*.json).  A cape with an EEPROM chip has every pin wired
// to a buffer, so all of them are reserved.  A virtual EEPROM describes a
// hand-wired set-up, so only the ports with pixels on them are, and only those
// of the driver in use.  (gpio-reserved-pins.spec.ts: pins of a cape's own
// inputs.)  A cape's EEPROM may also list pins to show or to hide.

test.skip(!container, 'writes cape files inside the run-web.sh container');

const CAPE = `${MEDIA}/tmp/cape-info.json`;
const STRINGS = `${MEDIA}/tmp/strings`;
const OUTPUTS = `${MEDIA}/config/co-pixelStrings.json`;

let restoreSettings: () => void;
test.beforeEach(() => {
  restoreSettings = snapshotSettings();
  setSettingInFile('showAllOptions', '0');
  inPlayer('sh', '-c', `if [ -e ${STRINGS} ]; then mv ${STRINGS} ${STRINGS}.fpp-tests; fi; mkdir -p ${STRINGS}`);
});
test.afterEach(() => {
  inPlayer('sh', '-c', `rm -rf ${STRINGS}; if [ -e ${STRINGS}.fpp-tests ]; then mv ${STRINGS}.fpp-tests ${STRINGS}; fi`);
  restoreSettings();
});

const withCape = (cape: object, fn: () => Promise<void>) =>
  keepingFile(CAPE, () => keepingFile(OUTPUTS, async () => {
    putFile(CAPE, JSON.stringify({ id: 'fpp-tests', name: 'fpp-tests cape', ...cape }));
    inPlayer('rm', '-f', OUTPUTS);
    await fn();
  }));

// What the Add dialog's pin list offers.
async function offered(page: Page): Promise<string[]> {
  await page.goto('/gpio.php');
  await page.locator('button[onclick="openAddModal()"]').click();
  await expect(page.locator('#gpioEditModal')).toBeVisible();
  return page.locator('#gpioModalPin option').evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value));
}

async function allPins(page: Page): Promise<string[]> {
  let pins: string[] = [];
  await withCape({}, async () => { pins = await offered(page); });
  expect(pins.length, `this player offers too few pins to test with: ${pins}`).toBeGreaterThanOrEqual(4);
  return pins;
}

test('every pin of a cape with an EEPROM chip is reserved, used or not', async ({ page }) => {
  const pins = await allPins(page);
  putFile(`${STRINGS}/fpp-tests.json`, JSON.stringify({ name: 'fpp-tests', driver: 'DPIPixels',
    outputs: [{ pin: pins[0] }, { pin: pins[1], description: 'fpp-tests roof' }] }));
  await withCape({ eepromLocation: '/sys/bus/i2c/devices/1-0050/eeprom' }, async () => {
    expect(await offered(page)).toEqual(pins.slice(2));
    await expect(page.locator('body')).toContainText('2 pin(s) reserved by cape');
  });
});
