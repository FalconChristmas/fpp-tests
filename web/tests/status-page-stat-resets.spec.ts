import { test, expect } from './fixtures';
import { failApi } from './fail-api';

// The status page's two Reset buttons, for the counts a user watches while
// finding out why a remote misses sync or a controller's data does not come
// in: MultiSync packets (ResetMultiSyncStats() in fpp.js) and input universes
// (ResetUniverseBytesReceived()).  A Reset that did nothing leaves old errors
// looking like new ones.

const stats = (packets: number, errors: number) => ({
  sourceIP: '192.0.2.10', hostname: 'show-player', lastReceiveTime: '2026-10-25 12:00:00',
  pktCommand: 0, pktSyncSeqOpen: 0, pktSyncSeqStart: 0, pktSyncSeqStop: 0, pktSyncSeqSync: packets,
  pktSyncMedOpen: 0, pktSyncMedStart: 0, pktSyncMedStop: 0, pktSyncMedSync: 0,
  pktBlank: 0, pktPing: 0, pktPlugin: 0, pktFPPCommand: 0, pktError: errors,
});

test("a remote's Reset has fppd clear its MultiSync counts, and shows them cleared", async ({ page }) => {
  // Remote mode is put in fppd's status pushes and the counts are the test's,
  // as in status-multisync-stats.spec.ts.
  await page.routeWebSocket('**/fppdws', (ws) => {
    const server = ws.connectToServer();
    server.onMessage((message) => {
      if (typeof message !== 'string') return ws.send(message);
      try {
        const msg = JSON.parse(message);
        if (msg?.type === 'snapshot' && msg.data?.status) Object.assign(msg.data.status, { mode: 8, mode_name: 'remote' });
        return ws.send(JSON.stringify(msg));
      } catch {
        return ws.send(message);
      }
    });
  });
  let cleared = false;
  await page.route('**/api/fppd/multiSyncStats**', (route) => {
    if (new URL(route.request().url()).searchParams.get('reset') === '1') cleared = true;
    return route.fulfill({ json: { masterIP: '192.0.2.10', masterHostname: 'show-player',
      systems: [cleared ? stats(0, 0) : stats(54321, 9876)] } });
  });
  await page.goto('/index.php');
  const box = page.locator('#remoteModeInfo');
  await expect(box).toBeVisible({ timeout: 15_000 });
  await box.locator('input[value="Update"]').click();
  const rows = page.locator('#syncStatsTable tbody tr');
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('54321');
  await expect(rows).toContainText('9876');
  expect(cleared, 'Update does not reset').toBe(false);

  await box.locator('input[value="Reset"]').click();
  await expect(rows).not.toContainText('54321');
  await expect(rows).not.toContainText('9876');
  await expect(rows).toContainText('show-player');
  expect(cleared).toBe(true);
});

test.describe('the input universes', () => {
  // The box is shown only while the player is bridging, and each status push
  // of a player that is not hides it again, so the button is clicked without
  // waiting for it to be on screen.
  const reset = (page: import('@playwright/test').Page) =>
    page.locator('#bridgeModeInfo input[value="Reset"]').dispatchEvent('click');

  test('Reset asks fppd to clear their counts and says it is done', async ({ page }) => {
    await page.goto('/index.php');
    const cleared = page.waitForResponse((r) => r.request().method() === 'DELETE' && new URL(r.url()).pathname === '/api/channel/input/stats');
    await reset(page);
    expect((await cleared).ok()).toBe(true);
    await expect(page.locator('.jGrowl-notification', { hasText: 'Stat Reset Complete' })).toBeVisible();
    await expect(page.locator('#dialogOKPopup')).toHaveCount(0);
  });

  test('a Reset that failed says so, not that it is done', async ({ page }) => {
    await failApi(page, '/api/channel/input/stats', 503, { methods: ['DELETE'] });
    await page.goto('/index.php');
    await reset(page);
    await expect(page.locator('#dialogOKPopup')).toContainText('Stat Reset failed. Check if FPPD is running.');
    await expect(page.locator('.jGrowl-notification', { hasText: 'Stat Reset Complete' })).toHaveCount(0);
  });
});
