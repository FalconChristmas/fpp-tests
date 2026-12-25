import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';

// ESPixelStick rows on the MultiSync page.  The two firmware generations
// answer status differently: 3.x only over its WebSocket at /ws (which the
// page reaches through the player's /proxy/<ip>/ws), 4.x on FPP's own
// /api/system/status, in the same batch as the FPP systems.  The systems
// list and the status batch are answered by the test.

const LOCAL = '192.168.0.13';
const ESPS3 = '192.168.0.31';
const ESPS4 = '192.168.0.32';

function system(address: string, hostname: string, typeId: number, version: string, local = 0) {
  return {
    address, hostname, local, fppMode: local ? 2 : 1, fppModeString: local ? 'player' : 'bridge',
    typeId, type: local ? 'Raspberry Pi 4' : 'ESPixelStick', model: local ? 'Raspberry Pi 4 Model B' : 'ESPixelStick',
    version, majorVersion: parseInt(version), minorVersion: 0, uuid: local ? 'M1-fpptests-local' : '',
    channelRanges: '', multiSyncCapable: local, multisync: false,
    lastSeen: 1780749445, lastSeenStr: '2026-06-06 07:37:25', HostDescription: '',
  };
}

const SYSTEMS = {
  systems: [
    system(LOCAL, 'FPPTESTLOCAL', 13, '10.x-master-1-gaaa1111bb', 1),
    system(ESPS3, 'fpptests-esps3', 0xc3, '3.2'),
    system(ESPS4, 'fpptests-esps4', 0xc3, '4.1'),
  ],
};

// What a 4.x stick answers on /api/system/status: no OSVersion, since it
// doesn't run FPP's OS.
const ESPS4_STATUS = {
  status_name: 'idle', mode_name: 'bridge', mode: 1, warnings: [],
  advancedView: { Platform: 'ESPixelStick', Version: '4.1', Utilization: { Uptime: '1 day' } },
};

async function openMultisync(page: Page, statusRequests: string[], sockets: string[]) {
  await page.setViewportSize({ width: 1600, height: 1000 });
  page.on('websocket', (ws) => sockets.push(ws.url()));
  await page.route('**/api/proxies', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/fppd/multiSyncSystems', (route) => route.fulfill({ json: SYSTEMS }));
  await page.route('**/api/system/status?**', (route) => {
    statusRequests.push(decodeURIComponent(route.request().url()));
    return route.fulfill({ json: { [ESPS4]: ESPS4_STATUS } });
  });
  await page.route('**/api/git/branches', (route) => route.fulfill({ json: ['master'] }));
  await page.route('**/api/files/uploads', (route) => route.fulfill({ json: { files: [] } }));
  await page.goto('/multisync.php');
}

test('each ESPixelStick generation is asked the way it can answer', async ({ page }) => {
  // Regression: c2175c947.  The generations were the wrong way round: 4.x
  // was polled over a WebSocket it no longer has and 3.x on an HTTP status
  // URL it never served, so neither ever reported.  A 4.x stick sends no
  // OSVersion, which showed as "OS: undefined".  Also covers 7a6786e8a: the
  // socket goes through the player's own /proxy/<ip>/ws, not straight at the
  // device (which CSP refuses).
  const statusRequests: string[] = [];
  const sockets: string[] = [];
  await openMultisync(page, statusRequests, sockets);
  await expect(page.locator('#fppSystems tr.systemRow')).toHaveCount(3, { timeout: 15_000 });
  await expect.poll(() => sockets.filter((u) => /\/ws$/.test(u)), { timeout: 10_000 })
    .toEqual([expect.stringContaining(`/proxy/${ESPS3}/ws`)]);
  const fppBatch = statusRequests.filter((u) => u.includes('type=FPP'));
  expect(fppBatch.some((u) => u.includes(`ip[]=${ESPS4}`)), fppBatch.join('\n')).toBe(true);
  expect(fppBatch.some((u) => u.includes(`ip[]=${ESPS3}`)), fppBatch.join('\n')).toBe(false);
  const row4 = page.locator('tr.systemRow', { hasText: 'fpptests-esps4' });
  await expect(row4).toContainText('Idle');
  await expect(row4).not.toContainText('undefined');
});

test('a stick whose WebSocket the browser refuses does not empty the table', async ({ page }) => {
  // Regression: 8b0cde7dd.  The sticks' sockets are opened before the rows
  // are loaded into the table, and new WebSocket() was not guarded: where the
  // browser refused one (Firefox throws when CSP blocks the URL; any browser
  // throws on an address it cannot parse) the throw unwound the render and the
  // whole system table stayed empty.  7a6786e8a had moved the probes out of
  // the row loop for this, which was not enough.  Here every stick socket
  // throws.
  await page.addInitScript(() => {
    const Real = window.WebSocket;
    const Fake: any = function (url: string, protocols?: string | string[]) {
      if (/\/ws$/.test(String(url))) {
        throw new DOMException('The operation is insecure.', 'SecurityError');
      }
      return new Real(url, protocols);
    };
    Fake.prototype = Real.prototype;
    for (const k of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED']) Fake[k] = (Real as any)[k];
    (window as any).WebSocket = Fake;
  });
  await openMultisync(page, [], []);
  await expect(page.locator('#fppSystems tr.systemRow')).toHaveCount(3, { timeout: 15_000 });
  await expect(page.locator('tr.systemRow', { hasText: 'fpptests-esps3' })).toBeVisible();
  await expect(page.locator('tr.systemRow', { hasText: 'FPPTESTLOCAL' })).toBeVisible();
});

// The last test ticks Auto Refresh, which the player keeps: with it on, the
// table is redrawn every two seconds in every spec that follows.
test.afterEach(async ({ request }) => {
  await request.put('/api/settings/MultiSyncRefreshStatus', { data: '0' });
});

test('a 3.x stick shows what it says over its WebSocket, and is asked again on a refresh', async ({ page }) => {
  // The two-letter commands of the 3.x firmware: G1 is its config, G2 its
  // version, XJ its status.  An XA is only answered by newer ones.
  const sent: string[] = [];
  let packets = 100;
  const send = { G1: () => ({ device: { id: 'fpptests porch <b>' }, network: {} }), G2: () => ({ version: '3.2-fpptests' }),
    XJ: () => ({ system: { rssi: '-70', freeheap: '20000', uptime: '7384000' },
      e131: { universe: '1', uniLast: '4', num_packets: String(packets), seq_errors: '3', packet_errors: '2', last_clientIP: '0.0.0.0' } }) };
  await page.routeWebSocket(new RegExp(`/proxy/${ESPS3.replace(/\./g, '\\.')}/ws$`), (ws) => {
    ws.onMessage((m) => {
      sent.push(String(m));
      const answer = send[String(m) as keyof typeof send];
      if (answer) ws.send(String(m) + JSON.stringify(answer()));
    });
  });
  await openMultisync(page, [], []);
  const row = page.locator('#fppSystems tr.systemRow', { hasText: 'fpptests-esps3' });
  await expect(row).toContainText(/Tot Pkts:\s*100\s*Seq Errs:\s*3\s*Pkt Errs:\s*2/, { timeout: 15_000 });
  await expect(row).toContainText('3.2-fpptests');
  // The name set on the stick, as text; and how long it has been up.
  await expect(row.locator('.hostDescriptionSM')).toHaveText('fpptests porch <b>');
  await expect(row).toContainText(/UP:\s*2h/);
  // -70 dBm is 60%: next to its address.
  await expect(row.locator('.wifi-icon')).toHaveAttribute('title', '60% -70dBm');
  await expect(row.locator('.wifi-icon')).toHaveClass(/wifi-good/);
  expect(sent.slice(0, 2)).toEqual(['G1', 'G2']);
  expect(sent).toContain('XJ');

  packets = 250;
  await page.locator('#refreshStatsButton').click();
  await expect(row).toContainText(/Tot Pkts:\s*250/);
  // And on its own while Auto Refresh is on, with the one socket.
  await page.locator('#MultiSyncRefreshStatus').check();
  packets = 300;
  await expect(row).toContainText(/Tot Pkts:\s*300/, { timeout: 10_000 });
  expect(sent.filter((m) => m === 'G1')).toHaveLength(1);
});
