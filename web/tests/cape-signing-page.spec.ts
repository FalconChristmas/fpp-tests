import { test, expect } from './fixtures';
import type { Page, Route } from '@playwright/test';
import { container, inPlayer } from './container';
import { FakeHttps } from './fake-https';
import { exists, putFile, readFile, snapshotSettings, setSettingInFile } from './settings-file';

// The Cape Info page's side of licensing a cape: redeeming a voucher and
// signing with the order it gives, signing through the browser when only the
// browser reaches the signing site, and the offline packet.  A voucher is
// paid for and is used up once redeemed, so the order and key it gave must
// stay in view when the signing after it fails; and a failure at any step
// must be said, not shown as a cape that is signed.
//
// The player's own API answers are stood in for here; what the player does
// with them is in cape-signing-*.spec.ts and cape-voucher-redemption.spec.ts.
//
// Coverage: no fix is behind these.

test.skip(!container, 'puts an unsigned cape in the run-web.sh player');

// The browser asks the signing site itself, which the page's CSP admits by its
// real name only.
test.use({ bypassCSP: true });

const MEDIA = '/home/fpp/media';
const CAPE_INFO = `${MEDIA}/tmp/cape-info.json`;
const CONFIGS = [`${MEDIA}/config/co-bbbStrings.json`, `${MEDIA}/config/co-pixelStrings.json`];
const KEY = 'FPPAFK-ABC123-DEF456-GHJ789-KLM012';

let saved: Record<string, string | null> = {};
let restoreSettings: () => void;
test.beforeEach(() => {
  restoreSettings = snapshotSettings();
  saved = {};
  for (const p of [CAPE_INFO, ...CONFIGS]) saved[p] = exists(p) ? readFile(p) : null;
  inPlayer('mkdir', '-p', `${MEDIA}/tmp`);
  const strings = JSON.stringify({ channelOutputs: [{ type: 'DPIPixels', enabled: 1, startChannel: 1, channelCount: -1, outputs: [] }] });
  for (const p of CONFIGS) putFile(p, strings);
  putFile(CAPE_INFO, JSON.stringify({ id: 'FppTestsHat', name: 'fpp-tests string hat', version: '1.0', serialNumber: 'SN0001', provides: ['strings'] }));
  setSettingInFile('voucherRedeemed', '');
  // Nothing answers there: the player is offline as far as signing goes.
  setSettingInFile('SigningAPIHost', 'localhost:1');
});
test.afterEach(() => {
  for (const [p, content] of Object.entries(saved)) {
    if (content === null) inPlayer('rm', '-f', p); else putFile(p, content);
  }
  restoreSettings();
});

// Opens the page with the browser able to reach the signing site, which the
// player can't; answers what `api` names (by the end of its path) and keeps
// what was sent to each.
async function open(page: Page, api: Record<string, (body: string) => object | number>) {
  const sent: { to: string; body: string }[] = [];
  const alerts: string[] = [];
  page.on('dialog', (d) => { alerts.push(d.message()); return d.accept(); });
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' };
  await page.route((u) => u.host === 'localhost:1' || /\/api\/cape\/eeprom\/(voucher|sign|signingData|signingFile)(\/|$)/.test(u.pathname), (route: Route) => {
    const r = route.request();
    const path = new URL(r.url()).pathname;
    if (path.endsWith('internetTest.js')) return route.fulfill({ status: 200, body: '// ok', headers: cors });
    if (r.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    const to = `${r.method()} ${path}`;
    const answer = Object.entries(api).find(([k]) => to.startsWith(k))?.[1];
    sent.push({ to, body: r.postData() ?? '' });
    const a = answer ? answer(r.postData() ?? '') : 404;
    return typeof a === 'number' ? route.fulfill({ status: a, body: '', headers: cors }) : route.fulfill({ json: a, headers: cors });
  });
  await page.goto('/cape-info.php');
  await page.locator('#eeprom-signature-tab').click();
  return { sent, alerts };
}
const log = (page: Page) => page.locator('#upgradeText');
const logged = (page: Page) => log(page).evaluate((e) => (e as HTMLTextAreaElement).value || e.textContent || '');

async function fillVoucher(page: Page, o: Record<string, string> = {}) {
  await page.locator('#eeprom-voucher-tab').click();
  const v = { Number: 'good-1234', FName: 'Zoë', LName: 'Tester', Email: 'zoe@example.com', Password: 'good-pass1', ...o };
  for (const [k, x] of Object.entries(v)) await page.locator(`#voucher${k}`).fill(x);
  await page.locator('input[value="Redeem Voucher"]').click();
}

// The Voucher Redemption tab is only there while the player reaches the
// signing site, which is a stand-in inside it.
test.describe('with the signing site in reach of the player', () => {
const SITE = 'signing.fpp-tests.example';
let fake: FakeHttps;
test.beforeAll(() => {
  fake = new FakeHttps([SITE], { '/js/internetTest.js': { body: '// ok' } });
  fake.start();
});
test.afterAll(() => fake.stop());
test.beforeEach(() => setSettingInFile('SigningAPIHost', SITE));

test('a redeemed voucher signs the cape with the order and key it gave', async ({ page }) => {
  const { sent } = await open(page, {
    'POST /api/cape/eeprom/voucher': () => ({ Status: 'OK', order: '4242', key: KEY }),
    'POST /api/cape/eeprom/sign/': () => ({ Status: 'OK' }),
  });
  await fillVoucher(page);
  await expect.poll(() => logged(page)).toContain('Signing Complete.  Please reboot.');
  expect(sent.map((s) => s.to)).toEqual(['POST /api/cape/eeprom/voucher', `POST /api/cape/eeprom/sign/${KEY}/4242`]);
  expect(JSON.parse(sent[0].body)).toEqual({ voucher: 'GOOD-1234', first_name: 'Zoë', last_name: 'Tester', email: 'zoe@example.com', password: 'good-pass1' });
  await expect(page.locator('#upgradeDialogButton')).toBeEnabled();
});

for (const [what, answer, says] of [
  ['refused by the signing site', { Status: 'ERROR', Message: 'fpp-tests refusal' }, 'ERROR signing EEPROM:\n\nfpp-tests refusal'],
  ['not answered', 500, 'ERROR calling signing API'],
] as const) {
  test(`signing ${what} after a voucher is redeemed leaves its order and key in view`, async ({ page }) => {
    await open(page, {
      'POST /api/cape/eeprom/voucher': () => ({ Status: 'OK', order: '4242', key: KEY }),
      'POST /api/cape/eeprom/sign/': () => answer as any,
    });
    await fillVoucher(page);
    await expect.poll(() => logged(page)).toContain(says);
    const text = await logged(page);
    expect(text).toContain('Order Number: 4242');
    expect(text).toContain(`License Key: ${KEY}`);
    expect(text).not.toContain('Signing Complete');
    // The dialog waits to be closed, and closing it does not load the page again.
    await page.evaluate(() => { (window as any).fppTestsSamePage = true; });
    await page.locator('#upgradeDialogButton').click();
    await expect(page.locator('#upgradePopup')).toBeHidden();
    expect(await page.evaluate(() => (window as any).fppTestsSamePage)).toBe(true);
  });
}

test('a voucher that is refused signs nothing, and says why', async ({ page }) => {
  let answer: object | number = { Status: 'ERROR', Message: 'fpp-tests: already used' };
  const { sent } = await open(page, { 'POST /api/cape/eeprom/voucher': () => answer });
  await fillVoucher(page);
  await expect.poll(() => logged(page)).toContain('ERROR redeeming voucher:\n\nfpp-tests: already used');
  await page.locator('#upgradeDialogButton').click();
  await expect(page.locator('#upgradePopup')).toBeHidden();
  answer = 500;
  await page.locator('input[value="Redeem Voucher"]').click();
  await expect.poll(() => logged(page)).toContain('ERROR calling signing API');
  expect(sent.map((s) => s.to)).toEqual(Array(2).fill('POST /api/cape/eeprom/voucher'));
  expect(inPlayer('sh', '-c', `grep '^voucherRedeemed' ${MEDIA}/settings || true`)).not.toContain('1');
});

test('a voucher form with something wrong in it is refused before the voucher is sent', async ({ page }) => {
  const { sent, alerts } = await open(page, { 'POST /api/cape/eeprom/voucher': () => 500 });
  for (const [o, says] of [
    [{ Number: 'no spaces' }, 'Invalid Voucher Number'],
    [{ FName: 'A;B' }, 'Invalid characters in first name'],
    [{ LName: '' }, 'Invalid characters in last name'],
    [{ Email: 'nobody' }, 'Invalid Email address'],
    [{ Password: 'short' }, 'Invalid characters in password or length too short'],
    [{ Password: 'has a space' }, 'Invalid characters in password or length too short'],
  ] as [Record<string, string>, string][]) {
    const n = alerts.length;
    await fillVoucher(page, o);
    await expect.poll(() => alerts.length).toBe(n + 1);
    expect(alerts[n]).toContain(says);
  }
  expect(sent).toEqual([]);
  await expect(page.locator('#upgradePopup')).toHaveCount(0);
});
});

const PACKET = { key: KEY, order: '4242', serial: 'SN0001', eeprom: 'fpp-tests unsigned' };
const SIGNED = { Status: 'OK', key: KEY, order: '4242', eeprom: 'fpp-tests signed' };
async function signViaBrowser(page: Page) {
  await expect(page.locator('#orderNumber')).toBeVisible();
  await page.locator('#orderNumber').fill('4242');
  await page.locator('#licenseKey').fill(KEY.toLowerCase());
  await page.locator('input[value="Sign EEPROM"]').click();
}

test("the browser takes the packet to the signing site and the signed one back to the player", async ({ page }) => {
  const { sent } = await open(page, {
    'GET /api/cape/eeprom/signingData/': () => PACKET,
    'POST /api/fpp/eeprom/sign': () => SIGNED,
    'POST /api/cape/eeprom/signingData': () => ({ Status: 'OK' }),
  });
  await signViaBrowser(page);
  await expect.poll(() => logged(page)).toContain('- Signing Complete.  Please reboot.');
  expect(sent.map((s) => s.to)).toEqual([`GET /api/cape/eeprom/signingData/${KEY}/4242`, 'POST /api/fpp/eeprom/sign', 'POST /api/cape/eeprom/signingData']);
  expect(JSON.parse(sent[1].body)).toEqual(PACKET);
  expect(JSON.parse(sent[2].body)).toEqual(SIGNED);
});

test('signing through the browser that fails at any step says which, and goes no further', async ({ page }) => {
  const ok = { get: PACKET as any, sign: SIGNED as any, put: { Status: 'OK' } as any };
  const now = { ...ok };
  const { sent } = await open(page, {
    'GET /api/cape/eeprom/signingData/': () => now.get,
    'POST /api/fpp/eeprom/sign': () => now.sign,
    'POST /api/cape/eeprom/signingData': () => now.put,
  });
  for (const [wrong, says, requests] of [
    [{ get: 500 }, 'ERROR retrieving signing packet from FPP', 1],
    [{ get: { Status: 'ERROR', Message: 'fpp-tests no eeprom' } }, 'ERROR retrieving signing packet: fpp-tests no eeprom', 1],
    [{ sign: 500 }, 'ERROR uploading signing packet', 2],
    [{ sign: { Status: 'ERROR', Message: 'fpp-tests bad order' } }, 'ERROR signing packet: fpp-tests bad order', 2],
    [{ put: 500 }, 'ERROR uploading signed packet', 3],
    [{ put: { Status: 'ERROR', Message: 'fpp-tests write failed' } }, 'ERROR processing signed packet: fpp-tests write failed', 3],
  ] as [object, string, number][]) {
    Object.assign(now, ok, wrong);
    sent.length = 0;
    await signViaBrowser(page);
    await expect.poll(() => logged(page)).toContain(says);
    expect(await logged(page), says).not.toContain('Signing Complete');
    expect(sent.length, says).toBe(requests);
    await page.locator('#upgradeDialogButton').click();
    await expect(page.locator('#upgradePopup')).toBeHidden();
  }
});

test('the offline packet is asked for with the order and key as typed, and a wrong one is refused', async ({ page }) => {
  const { sent, alerts } = await open(page, { 'GET /api/cape/eeprom/signingFile/': () => ({ fpp: 'tests' }) });
  await page.locator('#eeprom-offline-tab').click();
  const ask = async (order: string, key: string) => {
    await page.locator('#offlineOrderNumber').fill(order);
    await page.locator('#offlineLicenseKey').fill(key);
    await page.locator('input[value="Download Offline Signing Packet"]').click();
  };
  await ask('12a', KEY);
  await ask('4242', 'FPPAFK-ABC123');
  expect(alerts.map((a) => a.split('.')[0])).toEqual(['Invalid Order Number', 'Invalid License Key Format']);
  expect(sent).toEqual([]);
  await ask('4242', KEY.toLowerCase());
  await expect.poll(() => sent.map((s) => s.to)).toEqual([`GET /api/cape/eeprom/signingFile/${KEY}/4242`]);
});
