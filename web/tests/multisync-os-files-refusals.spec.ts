import { test, expect } from './fixtures';
import { LOCAL, fppStatus, fppSystem, openMultiSyncPage, statusesIn, tickSystems } from './multisync-page';

// The MultiSync page's two OS actions on a mixed set of systems.  An image
// for another board, or one that fills the remote's disk, must not be sent:
// Copy OS Upgrade Files goes by each remote's own platform and free space
// (multisync-os-files.spec.ts copies one to a real player), and Upgrade OS
// offers the images the ticked systems have.

const PI = '192.0.2.21';
const PI_FULL = '192.0.2.22';
const BBB = '192.0.2.23';
const BB64 = '192.0.2.24';
const SILENT = '192.0.2.25';
const PI_IMAGE = 'Pi64-10.5_2026-10-fpptests.fppos';
const BBB_IMAGE = 'BBB-10.5_2026-10-fpptests.fppos';

const disk = (Free: number) => ({ Utilization: { CPU: 1, Memory: 2, Disk: { Media: { Free, Total: 60e9 } } } });
const STATUS: Record<string, unknown> = {
  [PI]: fppStatus(),
  // Room for the image, but not with the 5% the page leaves free.
  [PI_FULL]: fppStatus({}, disk(3.1e9)),
  [BBB]: fppStatus({}, { Platform: 'BeagleBone Black' }),
  [BB64]: fppStatus({}, { Platform: 'BeagleBone 64' }),
};
const stub = {
  systems: [
    fppSystem(LOCAL, 'fpptests-local'), fppSystem(PI, 'fpptests-pi'), fppSystem(PI_FULL, 'fpptests-full'),
    fppSystem(BBB, 'fpptests-bbb', { typeId: 0x41, type: 'BeagleBone Black' }),
    fppSystem(BB64, 'fpptests-bb64', { typeId: 0x43, type: 'BeagleBone 64' }),
    fppSystem(SILENT, 'fpptests-silent'),
  ],
  status: (ips: string[]) => Object.fromEntries(ips.filter((ip) => STATUS[ip]).map((ip) => [ip, STATUS[ip]])),
  uploads: [
    { name: PI_IMAGE, sizeBytes: 3e9 }, { name: BBB_IMAGE, sizeBytes: 2e9 },
    { name: 'Other-10.5.fppos', sizeBytes: 1e9 }, { name: 'notes.txt', sizeBytes: 10 },
  ],
};

test('OS images are copied only to systems of their own kind with room for them', async ({ page }) => {
  const runs = await openMultiSyncPage(page, stub);
  await statusesIn(page, Object.keys(STATUS));
  await page.selectOption('#multiAction', 'copyOSFiles');
  // Only images of a kind the page knows are offered.
  const offered = page.locator('#copyOSOptionsDetails .row');
  await expect(offered).toHaveCount(2);
  await expect(offered.nth(0)).toContainText('PI');
  await expect(offered.nth(1)).toContainText('BBB');
  for (const box of await offered.locator('input').all()) await box.check();

  await tickSystems(page, [PI, PI_FULL, BBB, BB64, SILENT]);
  await page.locator('#performActionButton').click();
  await expect.poll(() => runs.length).toBe(1);
  expect(runs[0].jobs.map((j) => [j.ip, j.type, j.dir, j.files]).sort()).toEqual([
    [PI, 'pushFiles', 'uploads', [PI_IMAGE]],
    [BBB, 'pushFiles', 'uploads', [BBB_IMAGE]],
  ]);
  // And why each of the others got nothing.
  for (const why of [
    `Insufficient free disk space on remote ${PI_FULL}. Skipping`,
    `${BBB_IMAGE} isn't compatible with ${PI_FULL}. Skipping`,
    `${PI_IMAGE} isn't compatible with ${BB64}. Skipping`,
    `${BBB_IMAGE} isn't compatible with ${BB64}. Skipping`,
    `Unable to locate data for ${SILENT}. Skipping`,
  ]) await expect(page.locator('.jGrowl-message', { hasText: why })).toBeVisible();
});

test('Copy OS Upgrade Files with no image or no system ticked says so and copies nothing', async ({ page }) => {
  const runs = await openMultiSyncPage(page, stub);
  await statusesIn(page, Object.keys(STATUS));
  await page.selectOption('#multiAction', 'copyOSFiles');
  await tickSystems(page, [PI]);
  await page.locator('#performActionButton').click();
  await expect(page.locator('.jGrowl-message', { hasText: 'No OS Upgrade files were selected' })).toBeVisible();
  await expect(page.locator(`input.remoteCheckbox[name="${PI}"]`)).not.toBeChecked();

  await page.locator(`[id="${PI_IMAGE}"]`).check();
  await page.locator('#performActionButton').click();
  await expect(page.locator('.jGrowl-message', { hasText: 'No remote FPP systems were selected' })).toBeVisible();
  expect(runs).toEqual([]);
  // The same image and system, both ticked, are sent.
  await tickSystems(page, [PI]);
  await page.locator('#performActionButton').click();
  await expect.poll(() => runs.length).toBe(1);
  expect(runs[0].jobs.map((j) => [j.ip, j.files])).toEqual([[PI, [PI_IMAGE]]]);
});

test('Upgrade OS lists the images of the first ticked system that has any, and sends nothing until one is chosen', async ({ page }) => {
  const asked: string[] = [];
  await page.route('**/api/remoteAction?**', (r) => {
    const q = new URL(r.request().url()).searchParams;
    asked.push(`${q.get('action')} ${q.get('ip')}`);
    // One that is gone, one with no images, and one with a current image and
    // one from before the upgrade page could apply it.
    if (q.get('ip') === PI) return r.abort();
    if (q.get('ip') === PI_FULL) return r.fulfill({ json: { files: [] } });
    return r.fulfill({ json: { files: [{ asset_id: 400000000, filename: PI_IMAGE }, { asset_id: 100, filename: 'Pi-5.0.fppos' }] } });
  });
  const alerts: string[] = [];
  page.on('dialog', (d) => { alerts.push(d.message()); return d.accept(); });
  const runs = await openMultiSyncPage(page, { ...stub,
    status: (ips) => ({ ...stub.status(ips), ...(ips.includes(SILENT) ? { [SILENT]: fppStatus() } : {}) }) });
  await statusesIn(page, [...Object.keys(STATUS), SILENT]);

  const warning = page.locator('#osUpgradeWarning');
  await page.selectOption('#multiAction', 'upgradeOS');
  await expect(warning).toHaveText('You must select at least one remote system.');
  await expect(page.locator('#OSSelect')).toBeHidden();
  // Boards of two kinds have no image in common.
  await page.selectOption('#multiAction', 'noop');
  await tickSystems(page, [PI, BBB]);
  await page.selectOption('#multiAction', 'upgradeOS');
  await expect(warning).toHaveText('All selected systems must have the same platform. Currently selected: BeagleBone Black, Raspberry Pi');
  await expect(page.locator('#OSSelect')).toBeHidden();
  expect(asked).toEqual([]);

  // Three of a kind: each is asked in turn until one has an image.
  await page.selectOption('#multiAction', 'noop');
  await page.locator(`input.remoteCheckbox[name="${BBB}"]`).uncheck();
  await tickSystems(page, [PI_FULL, SILENT]);
  await page.selectOption('#multiAction', 'upgradeOS');
  await expect(page.locator('#OSSelect')).toBeVisible();
  expect(asked.sort()).toEqual([PI, PI_FULL, SILENT].map((ip) => `listUpgrades ${ip}`));
  await expect(page.locator('#OSSelect option')).toHaveText(['-- Choose an OS Version --', PI_IMAGE]);

  await page.locator('#performActionButton').click();
  await expect.poll(() => alerts).toEqual(['Please select a valid OS upgrade file to upgrade to.']);
  expect(runs).toEqual([]);
  await page.selectOption('#OSSelect', { label: PI_IMAGE });
  await page.locator('#performActionButton').click();
  await expect.poll(() => runs.length).toBe(1);
  expect(runs[0].jobs.map((j) => [j.type, j.ip, j.os]).sort()).toEqual([PI, PI_FULL, SILENT].map((ip) => ['upgradeOS', ip, PI_IMAGE]));
});
