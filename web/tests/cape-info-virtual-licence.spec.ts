import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container, inPlayer } from './container';
import { exists, putFile, readFile } from './settings-file';
import { FakeHttps } from './fake-https';

// The Cape Info page for a virtual EEPROM (serial number FPP-INTERNAL) and
// what its signature licenses: whether a key is still wanted, and what the
// licence is tied to.  The cape is put where cape detection unpacks it
// (media/tmp/cape-info.json).  cape-info-signing-status.spec.ts and
// cape-info-licensing-rows.spec.ts have a cape's own chip.

test.skip(!container, 'seeds files inside the run-web.sh container');

const MEDIA = '/home/fpp/media';
const CAPE = `${MEDIA}/tmp/cape-info.json`, STRINGS = `${MEDIA}/config/co-pixelStrings.json`;
const DEFAULTS = `${MEDIA}/tmp/strings/fpp-tests.json`;
const FILES = [CAPE, STRINGS];
let kept: (string | null)[] = [];
// The page asks the signing service for a file before it offers the form.
let fake: FakeHttps;
test.beforeAll(() => {
  fake = new FakeHttps(['api.FalconPlayer.com', 'api.falconplayer.com']);
  fake.start();
  fake.routes({ '/js/internetTest.js': { json: {} } });
});
test.afterAll(() => fake.stop());
test.beforeEach(() => {
  kept = FILES.map((f) => (exists(f) ? readFile(f) : null));
  putFile(STRINGS, JSON.stringify({ channelOutputs: [{ type: 'DPIPixels', enabled: 1, startChannel: 1, channelCount: -1, outputs: [] }] }));
});
test.afterEach(() => {
  FILES.forEach((f, i) => { const k = kept[i]; if (k === null) inPlayer('rm', '-f', f); else putFile(f, k); });
  inPlayer('rm', '-f', DEFAULTS);
});

async function open(page: Page, extra: object) {
  inPlayer('mkdir', '-p', `${MEDIA}/tmp`);
  putFile(CAPE, JSON.stringify({ id: 'FppTestsHat', name: 'fpp-tests hat', version: '1.0', serialNumber: 'FPP-INTERNAL', provides: ['strings'], ...extra }));
  await page.goto('/cape-info.php');
}
const body = (page: Page) => page.locator('body');
const row = (page: Page, label: string) => page.locator(`xpath=//tr[td/b[contains(., '${label}')]]`);

test("a virtual EEPROM licensed by FPP's key shows its licence, what it is tied to, and the signing form", async ({ page }) => {
  await open(page, { verifiedKeyId: 'fp', signed: { licensePorts: 9999, licenseKey: ['AAAA-1111', 'BBBB-2222'],
    capeSerial: 'CAPE-77', deviceSerial: 'M1-0123456789', signTime: 1700000000 } });
  await expect(body(page)).toContainText("virtual EEPROM signed with the 'fp' key and the DPIPixels Channel Output driver");
  await expect(body(page)).toContainText('already licensed for it\'s full set of outputs');
  await page.locator('#eeprom-signature-tab').click();
  await expect(page.locator('#licenseKey')).toBeVisible();
  await expect(row(page, 'Licensed Outputs')).toContainText('Unlimited');
  await expect(row(page, 'Licensed Serial')).toContainText('CAPE-77');
  await expect(row(page, 'Licensed Device')).toContainText('M1-0123456789');
  await expect(row(page, 'EEPROM Signed at')).toContainText('2023-11-1');

  // Every key is masked until the eye is clicked.
  const keys = page.locator('td.keyShow');
  await expect(keys).toHaveText(['AAAA-1111', 'BBBB-2222']);
  await expect(keys.nth(1)).toBeHidden();
  await page.locator('#keyVisibilityIcon').click();
  await expect(keys.nth(0)).toBeVisible();
  await expect(keys.nth(1)).toBeVisible();
});

test("one signed with a vendor's key is licensed for all its outputs, and is offered no signing form", async ({ page }) => {
  await open(page, { verifiedKeyId: 'ab' });
  await expect(body(page)).toContainText("virtual EEPROM signed with the 'ab' key");
  await expect(body(page)).toContainText("This cape is licensed for it's full set of outputs.");
  await expect(page.locator('#licenseKey')).toHaveCount(0);
});

test('one whose location flag is wrong says it is being treated as unsigned', async ({ page }) => {
  await open(page, { validEepromLocation: false });
  await expect(body(page)).toContainText('The location field specified in this EEPROM is invalid so the EEPROM is being treated as unsigned');
});

test("a cape with no strings saved yet is named by its defaults' driver, and called what it is", async ({ page }) => {
  inPlayer('sh', '-c', `rm -f ${STRINGS}; mkdir -p ${MEDIA}/tmp/strings`);
  putFile(DEFAULTS, JSON.stringify({ driver: 'DPIPixels' }));
  await open(page, { hardwareType: 'Controller', verifiedKeyId: 'fp', serialNumber: 'SN1', signed: { licensePorts: 9999 } });
  await expect(body(page)).toContainText("Cape EEPROM is signed using the 'fp' key and uses the DPIPixels Channel Output driver");
  await expect(body(page)).toContainText('already licensed for an unlimited number of outputs');
  await expect(page.locator('.title, h1, title').filter({ hasText: 'Controller' }).first()).toBeAttached();
});
