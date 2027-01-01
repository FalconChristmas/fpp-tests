import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { container } from './container';

// A unicast universe's address on the E1.31 / ArtNet / DDP tab of Channel
// Outputs (co-universes.php).  fppd reads an address with no letters in it
// with inet_aton() (UDPOutputData::toInetAddr), which takes an octet with a
// leading zero as octal: "10.0.0.010" sends to 10.0.0.8.

test.skip(!container, "changes the player's output config");

const config = (address: string) => ({ channelOutputs: [{ type: 'universes', enabled: 1, interface: 'eth0',
  threaded: 1, startChannel: 1, channelCount: -1, universes: [{ active: 1, description: 'fpp-tests zeros', id: 1,
    startChannel: 1, universeCount: 1, channelCount: 510, type: 1, address, priority: 0, monitor: 0, deDuplicate: 0 }] }] });

const stored = async (request: APIRequestContext) =>
  (await (await request.get('/api/channel/output/universeOutputs')).json()).channelOutputs[0].universes[0].address;

let before: string | null = null;
test.beforeEach(async ({ request }) => {
  const r = await request.get('/api/channel/output/universeOutputs');
  before = r.ok() ? await r.text() : null;
});
test.afterEach(async ({ request }) => {
  await request.post('/api/channel/output/universeOutputs', {
    data: Buffer.from(before && !before.includes('File not found') ? before : '{"channelOutputs": []}'),
  });
});

test('a unicast address with a leading zero in an octet is refused', async ({ page, request }) => {
  // Regression: 427204159 (found checking b170bbca9, #2011).  The
  // universes page calls validateIPaddress() with hostnames allowed, and
  // "10.0.0.010" -- digits and dots -- passed the hostname pattern, so the
  // leading-zero check that commit added never applied here.  It was
  // saved, and fppd sent that universe to 10.0.0.8.
  const r = await request.post('/api/channel/output/universeOutputs', { data: config('10.0.0.5') });
  expect(r.ok()).toBe(true);
  page.on('dialog', (d) => d.accept());
  await page.goto('/channeloutputs.php');
  await page.locator('#tab-e131-tab').click();
  const ip = page.locator('#tblUniversesBody > tr').first().locator('input.txtIP');
  await expect(ip).toHaveValue('10.0.0.5', { timeout: 15_000 });
  await ip.fill('10.0.0.010');
  await ip.dispatchEvent('change');
  const saves: string[] = [];
  page.on('request', (r) => { if (r.method() === 'POST' && r.url().includes('/api/channel/output/')) saves.push(r.url()); });
  await page.locator('#frmUniverses input[value="Save"]:not(.Zebra_Pin_Clone *)').click();
  // Refused in the page, and nothing sent: a save goes from the same click,
  // and once a request the page makes after it is seen, one sent is too.
  await expect(page.locator('#dialogOKPopup')).toContainText('Validation Failed');
  const marker = `fpp-tests-requests-seen-${Date.now()}`;
  const seen = page.waitForRequest((r) => r.url().includes(marker));
  await page.evaluate((m) => { fetch(`api/fppd/version?${m}`).catch(() => {}); }, marker);
  await seen;
  expect(saves, 'the address was sent to be saved').toEqual([]);
  expect(await stored(request)).toBe('10.0.0.5');
});

test('a unicast hostname is still saved', async ({ page, request }) => {
  // The other side of 427204159: names, including ones with digits in
  // them, are still allowed; only an all-digits-and-dots address must be
  // a dotted quad.
  // Also 42004efa2: a dotted name (here a three-label one) passes the
  // hostname pattern, which used to refuse any name with a dot in it.
  const r = await request.post('/api/channel/output/universeOutputs', { data: config('10.0.0.5') });
  expect(r.ok()).toBe(true);
  page.on('dialog', (d) => d.accept());
  await page.goto('/channeloutputs.php');
  await page.locator('#tab-e131-tab').click();
  const ip = page.locator('#tblUniversesBody > tr').first().locator('input.txtIP');
  await expect(ip).toHaveValue('10.0.0.5', { timeout: 15_000 });
  await ip.fill('controller-2.example.test');
  await ip.dispatchEvent('change');
  await page.locator('#frmUniverses input[value="Save"]:not(.Zebra_Pin_Clone *)').click();
  await expect.poll(() => stored(request), { timeout: 5_000 }).toBe('controller-2.example.test');
});

for (const type of [1, 5, 8]) {
  test(`an active unicast output with no address is refused, an inactive one is saved (type ${type})`, async ({ page, request }) => {
    // Regression: 7180112293.  A blank address was saved, and fppd sent that
    // output's frames to 255.255.255.255: every device on the network.
    const start = config('10.0.0.5');
    start.channelOutputs[0].universes[0].type = type;
    const r = await request.post('/api/channel/output/universeOutputs', { data: start });
    expect(r.ok()).toBe(true);
    page.on('dialog', (d) => d.accept());
    await page.goto('/channeloutputs.php');
    await page.locator('#tab-e131-tab').click();
    const row = page.locator('#tblUniversesBody > tr').first();
    const ip = row.locator('input.txtIP');
    await expect(ip).toHaveValue('10.0.0.5', { timeout: 15_000 });
    await ip.fill('');
    await ip.dispatchEvent('change');
    const save = page.locator('#frmUniverses input[value="Save"]:not(.Zebra_Pin_Clone *)');
    await save.click();
    await expect(page.locator('#dialogOKPopup')).toContainText('Validation Failed');
    await expect(ip).toHaveCSS('border-top-color', 'rgb(255, 0, 0)');
    expect(await stored(request)).toBe('10.0.0.5');
    await page.reload();
    await page.locator('#tab-e131-tab').click();
    await expect(ip).toHaveValue('10.0.0.5', { timeout: 15_000 });
    await ip.fill('');
    await ip.dispatchEvent('change');
    await row.locator('input.chkActive').uncheck();
    await save.click();
    await expect.poll(() => stored(request), { timeout: 5_000 }).toBe('');
  });
}
