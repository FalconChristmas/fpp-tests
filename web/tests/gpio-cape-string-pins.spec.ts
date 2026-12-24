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

test('of a virtual EEPROM only the ports with pixels are reserved, a smart receiver\'s included', async ({ page }) => {
  const pins = await allPins(page);
  putFile(`${STRINGS}/fpp-tests.json`, JSON.stringify({ name: 'fpp-tests', driver: 'DPIPixels',
    outputs: [{ pin: pins[0] }, { pin: pins[1] }, { pin: pins[2] }] }));
  // The same cape's config for a driver that is not the one in use.
  putFile(`${STRINGS}/fpp-tests-other.json`, JSON.stringify({ name: 'fpp-tests-other', driver: 'RPIWS281X',
    outputs: [{ pin: pins[3] }] }));
  await withCape({ eepromLocation: '/home/fpp/media/config/cape-eeprom.bin' }, async () => {
    const strings = (pixelCount: number) => [{ startChannel: 0, pixelCount }];
    putFile(OUTPUTS, JSON.stringify({ channelOutputs: [{ enabled: 1, type: 'DPIPixels', subType: 'fpp-tests', outputs: [
      { portNumber: 0, virtualStrings: strings(50) },
      { portNumber: 1, virtualStrings: strings(0) },
      // Nothing on the first receiver, a string on the second.
      { portNumber: 2, virtualStrings: strings(0), virtualStringsB: strings(25) },
    ] }] }));
    expect(await offered(page), 'the pins in use are the first and third').toEqual(pins.filter((_, i) => i !== 0 && i !== 2));

    // With the output off nothing drives the pins.
    const off = JSON.parse(inPlayer('cat', OUTPUTS));
    off.channelOutputs[0].enabled = 0;
    putFile(OUTPUTS, JSON.stringify(off));
    expect(await offered(page)).toEqual(pins);
  });
});

test('the pins a cape hides are left out, and with a list to show only those are offered', async ({ page }) => {
  const pins = await allPins(page);
  const exactly = (p: string) => `^${p.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}$`;
  await withCape({ hide: { gpio: [exactly(pins[1])] } }, async () => {
    expect(await offered(page)).toEqual(pins.filter((p) => p !== pins[1]));
  });
  await withCape({ show: { gpio: [exactly(pins[0]), exactly(pins[2]), exactly(pins[3])] }, hide: { gpio: [exactly(pins[2])] } }, async () => {
    expect(await offered(page)).toEqual([pins[0], pins[3]]);
    setSettingInFile('showAllOptions', '1');
    expect(await offered(page), 'Show All Options lists them all').toEqual(pins);
  });
});
