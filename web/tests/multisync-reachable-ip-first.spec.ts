import { test, expect } from './fixtures';

// A device listed at two addresses shows the one this player can reach first,
// whichever order fppd lists them in.  fppd lists a remote's addresses in the
// remote's interface order, so a player whose eth0 is a controller-only
// network (10.10.10.x) led with an address the master can't reach (#3249).
// An address that is no closer than the first keeps its place.

const base = {
  fppMode: 8, fppModeString: 'remote', typeId: 13, type: 'Raspberry Pi 4', model: 'Raspberry Pi 4 Model B',
  version: '10.x-master-1-gaaa1111bb', majorVersion: 10, minorVersion: 1000, channelRanges: '',
  multiSyncCapable: 1, multisync: false, lastSeen: 1780749445, lastSeenStr: '2026-06-06 07:37:25', HostDescription: '',
};

const SYSTEMS = {
  systems: [
    { ...base, fppMode: 2, fppModeString: 'player', address: '192.168.4.10', hostname: 'FPPTESTLOCAL', local: 1, uuid: 'M1-fpptests-local' },
    // Controller network first, as eth0 enumerates before the USB adapter.
    { ...base, address: '10.10.10.1', hostname: 'FPPTESTREMOTE', local: 0, uuid: 'M1-fpptests-remote' },
    { ...base, address: '192.168.4.11', hostname: 'FPPTESTREMOTE', local: 0, uuid: 'M1-fpptests-remote' },
    // Already reachable first: the second address is no closer, so stays second.
    { ...base, address: '192.168.4.12', hostname: 'FPPTESTOTHER', local: 0, uuid: 'M1-fpptests-other' },
    { ...base, address: '10.10.10.2', hostname: 'FPPTESTOTHER', local: 0, uuid: 'M1-fpptests-other' },
  ],
};

test('a device lists the address this player can reach first', async ({ page }) => {
  // Fix: a9098c6f4 (#3249).
  await page.route('**/api/proxies', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/fppd/multiSyncSystems', (route) => route.fulfill({ json: SYSTEMS }));
  await page.route('**/api/system/status?**', (route) => route.fulfill({ json: {} }));
  await page.route('**/api/git/branches', (route) => route.fulfill({ json: ['master'] }));
  await page.route('**/api/files/uploads', (route) => route.fulfill({ json: { files: [] } }));
  await page.goto('/multisync.php');
  await expect(page.locator('#fppSystems tr.systemRow')).toHaveCount(3, { timeout: 15_000 });

  // The addresses in the IP Address cell, in the order shown.
  const ipCell = (host: string) => page.evaluate((h) => {
    const headers = Array.from(document.querySelectorAll('#fppSystemsTable thead th'));
    const col = headers.findIndex((th) => th.getAttribute('data-field') === 'ipaddress');
    const row = Array.from(document.querySelectorAll('#fppSystems tr.systemRow'))
      .find((r) => (r.textContent ?? '').includes(h)) as HTMLTableRowElement | undefined;
    if (col < 0 || !row) return [];
    // innerText, not textContent: the addresses are split by <br>, which
    // textContent drops, running "192.168.4.11" into "10.10.10.1".
    return (row.cells[col] as HTMLElement).innerText.match(/\d+\.\d+\.\d+\.\d+/g) ?? [];
  }, host);

  const remote = page.locator('tr.systemRow', { hasText: 'FPPTESTREMOTE' });
  await expect(remote).toHaveAttribute('data-iplist', '192.168.4.11,10.10.10.1');
  expect(await ipCell('FPPTESTREMOTE')).toEqual(['192.168.4.11', '10.10.10.1']);

  const other = page.locator('tr.systemRow', { hasText: 'FPPTESTOTHER' });
  await expect(other).toHaveAttribute('data-iplist', '192.168.4.12,10.10.10.2');
  expect(await ipCell('FPPTESTOTHER')).toEqual(['192.168.4.12', '10.10.10.2']);
});
