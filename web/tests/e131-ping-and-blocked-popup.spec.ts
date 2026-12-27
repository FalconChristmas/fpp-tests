import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';

// The Ping button of a row of the E1.31 / ArtNet / DDP outputs, and Open in a
// browser that blocks the new tab (e131-open-button.spec.ts has Open).

const CONTROLLER = '192.0.2.31';
const universe = (id: number, address: string) => ({ active: 1, description: `fpp-tests ${id}`, id, startChannel: 1, universeCount: 1,
  channelCount: 510, type: 1, address, priority: 0, monitor: 0, deDuplicate: 0 });

async function open(page: Page) {
  await page.route((u) => u.pathname === '/api/channel/output/universeOutputs', (r) => (r.request().method() !== 'GET' ? r.abort() : r.fulfill({
    json: { channelOutputs: [{ type: 'universes', enabled: 1, interface: 'eth0', threaded: 1, startChannel: 1, channelCount: -1,
      universes: [universe(1, '192.0.2.30'), universe(2, CONTROLLER)] }] } })));
  await page.goto('/channeloutputs.php');
  await page.locator('#tab-e131-tab').click();
  await expect(page.locator('#tblUniversesBody > tr')).toHaveCount(2, { timeout: 15_000 });
  return page.locator('#tblUniversesBody > tr').nth(1);
}

test("Ping pings the address in the button's own row", async ({ page }) => {
  const asked: string[] = [];
  await page.route((u) => u.pathname === '/ping.php', (r) => {
    asked.push(new URL(r.request().url()).search);
    return r.fulfill({ contentType: 'text/html', body: 'fpp-tests: 3 received' });
  });
  const row = await open(page);
  await row.locator('input.pingButton').click();
  await expect(page.locator('#pingDialog')).toContainText('fpp-tests: 3 received');
  await expect(page.locator('#pingDialog')).toContainText(`Ping ${CONTROLLER}`);
  expect(asked).toEqual([`?ip=${CONTROLLER}&count=3`]);
});

test('Open still opens the controller when the blank tab it asks for first is blocked', async ({ page }) => {
  const row = await open(page);
  await page.evaluate(() => {
    const w = window as any;
    w.fppTestsOpened = [];
    w.open = (...a: unknown[]) => { w.fppTestsOpened.push(a); return null; };
  });
  await row.locator('input.openButton').click();
  await expect.poll(() => page.evaluate(() => (window as any).fppTestsOpened)).toEqual([
    ['', '_blank'], [`http://${CONTROLLER}/`, '_blank', 'noopener']]);
});
