import { test, expect } from './fixtures';
import { LOCAL, fppStatus, fppSystem, openMultiSyncPage, systemRow } from './multisync-page';

// A remote with two network interfaces is one row with two addresses.  Files
// copied to it go to the one on a network this player is on, whichever was
// listed first; with neither on one, nothing is sent and its log says why.

const NEAR = '192.0.2.41';
const FAR = '198.51.100.41';
const LOST = ['198.51.100.42', '203.0.113.42'];
const ONE = '203.0.113.43';

test('files are copied to the address of a remote this player can reach', async ({ page }) => {
  const two = (name: string, ips: string[]) => ips.map((ip) => fppSystem(ip, name));
  const systems = [fppSystem(LOCAL, 'fpptests-local'), ...two('fpptests-near', [FAR, NEAR]), ...two('fpptests-lost', LOST),
    fppSystem(ONE, 'fpptests-one')];
  // Two entries of six are a second address of a row above them.
  const runs = await openMultiSyncPage(page, { systems, rows: 4, status: (ips) => Object.fromEntries(ips.map((ip) => [ip, fppStatus()])) });
  await page.selectOption('#multiAction', 'copyFiles');
  const lost = page.locator('#fppSystems tr.systemRow', { hasText: 'fpptests-lost' });
  const near = systemRow(page, NEAR);
  await expect(near).toContainText(FAR);
  for (const row of [near, lost, systemRow(page, ONE)]) await row.locator('input.remoteCheckbox').check();
  await page.locator('#performActionButton').click();
  await expect.poll(() => runs.length).toBe(1);
  // An only address is tried whatever network it is on: there may be a router.
  expect(runs[0].jobs.map((j) => [j.type, j.ip]).sort()).toEqual([['copyFiles', NEAR], ['copyFiles', ONE]]);
  const id = await lost.getAttribute('id');
  await expect(page.locator(`[id="${id}_logText"]`)).toHaveValue(/No IPs appear reachable for (198\.51\.100|203\.0\.113)\.42/);
});
