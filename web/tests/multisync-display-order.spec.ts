import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container, inPlayer } from './container';
import { LOCAL, fppStatus, fppSystem, holdFilterSearch, openMultiSyncPage } from './multisync-page';
import { setSettingInFile } from './settings-file';

// MultiSync's saved display order: in reorder mode the rows can be dragged,
// Save Display Order stores the order as the MultiSyncDisplayOrder setting
// (each system's uuid:<UUID>, or host:<name> without one, joined by "|"),
// and the page lists the systems in that order when it next loads -- the
// setting is read back by multisync.php itself.  The systems list is the
// test's, as in multisync.spec.ts; the setting is the player's own.

test.skip(!container, 'reads the stored setting inside the run-web.sh container');

function system(address: string, hostname: string, uuid: string, local = 0) {
  return {
    address, hostname, local, fppMode: local ? 2 : 8, fppModeString: local ? 'player' : 'remote',
    typeId: 13, type: 'Raspberry Pi 4', model: 'Raspberry Pi 4 Model B',
    version: '10.x-master-1-gaaa1111bb', majorVersion: 10, minorVersion: 0, uuid,
    channelRanges: '', multiSyncCapable: 1, multisync: false,
    lastSeen: 1780749445, lastSeenStr: '2026-06-06 07:37:25', HostDescription: '',
  };
}

const SYSTEMS = [
  system('192.168.0.13', 'fpptests-1', 'M1-fpptests-1', 1),
  system('192.168.0.21', 'fpptests-2', 'M1-fpptests-2'),
  system('192.168.0.22', 'fpptests-3', 'M1-fpptests-3'),
  system('192.168.0.23', 'fpptests-4', ''),
];

const clear = (page: Page) =>
  page.request.put('/api/settings/MultiSyncDisplayOrder', { data: '', headers: { 'Content-Type': 'text/plain' } });

test.afterEach(async ({ page }) => {
  await clear(page);
});

async function openMultisync(page: Page, systems = SYSTEMS) {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.route('**/api/proxies', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/fppd/multiSyncSystems', (route) => route.fulfill({ json: { systems } }));
  await page.route('**/api/system/status?**', (route) => route.fulfill({ json: {} }));
  await page.route('**/api/git/branches', (route) => route.fulfill({ json: ['master'] }));
  await page.route('**/api/files/uploads', (route) => route.fulfill({ json: { files: [] } }));
  await page.goto('/multisync.php');
  await expect(page.locator('#fppSystems tr.systemRow')).toHaveCount(4, { timeout: 15_000 });
}

async function hostnames(page: Page): Promise<string[]> {
  return page.locator('#fppSystems tr.systemRow').evaluateAll((rows) =>
    rows.map((r) => (r.querySelector('span[id^="fpp_"]')?.textContent ?? '').trim()));
}

// Drops one row below another by its grip, in reorder mode.  In steps, as in
// multisync.spec.ts.  Both grips are found and measured in one page.evaluate():
// the table can draw its rows again at any time, and a locator's boundingBox()
// or evaluateAll() may then measure a row that is gone.
async function dragBelow(page: Page, host: string, target: string) {
  await page.locator('#fppSystems tr.systemRow', { hasText: host }).locator('.reorder-grip').waitFor({ state: 'visible' });
  const [from, to] = await page.evaluate((hosts) => hosts.map((h) => {
    const row = [...document.querySelectorAll('#fppSystems tr.systemRow')].find((r) => r.textContent!.includes(h))!;
    const { x, y, width, height } = row.querySelector('.reorder-grip')!.getBoundingClientRect();
    return { x: x + width / 2, y, height };
  }), [host, target]);
  await page.mouse.move(from.x, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y + to.height * 0.75, { steps: 20 });
  await page.mouse.up();
}

// Presses Save Display Order; what the player then has stored.
async function saveOrder(page: Page): Promise<string> {
  const saved = page.waitForResponse((r) => r.url().includes('/api/settings/MultiSyncDisplayOrder') && r.request().method() === 'PUT');
  await page.locator('#saveDisplayOrderBtn').click();
  expect((await saved).ok()).toBe(true);
  return inPlayer('sh', '-c', "grep '^MultiSyncDisplayOrder ' /home/fpp/media/settings || true").trim();
}

const headingSorted = (page: Page) => page.locator('#fppSystemsTable thead th[aria-sort]')
  .evaluateAll((ths) => ths.map((th) => `${th.getAttribute('data-field')} ${th.getAttribute('aria-sort')}`));

test('a dragged order is saved, comes back on the next load, and Sort by Saved Order restores it', async ({ page }) => {
  // Feature: ac72949ca (#2065).  multisync.spec.ts checks that a drag
  // survives a refresh; this is the order being kept: saved, stored, and
  // used when the page is opened again.
  await clear(page);
  await openMultisync(page);
  await expect.poll(() => hostnames(page)).toEqual(['fpptests-1', 'fpptests-2', 'fpptests-3', 'fpptests-4']);

  await page.locator('#reorderModeBtn').click();
  await dragBelow(page, 'fpptests-1', 'fpptests-2');
  const dragged = ['fpptests-2', 'fpptests-1', 'fpptests-3', 'fpptests-4'];
  await expect.poll(() => hostnames(page)).toEqual(dragged);

  expect(await saveOrder(page))
    .toBe('MultiSyncDisplayOrder = "uuid:M1-fpptests-2|uuid:M1-fpptests-1|uuid:M1-fpptests-3|host:fpptests-4"');

  // Opened again: the saved order, not the hostname sort.
  await openMultisync(page);
  await expect.poll(() => hostnames(page)).toEqual(dragged);

  // Sorted by a column, then back to the saved order.
  await page.locator('#fppSystemsTable thead th[data-field="hostname"] .sortable').click();
  await expect.poll(() => hostnames(page)).not.toEqual(dragged);
  await page.locator('#sortBySavedOrderBtn').click();
  await expect.poll(() => hostnames(page)).toEqual(dragged);
});

test('a cleared order is gone for good, and one an older FPP saved is still used', async ({ page }) => {
  const stored = () => inPlayer('sh', '-c', "grep '^MultiSyncDisplayOrder ' /home/fpp/media/settings || true").trim();
  // First stored as JSON, in quotes the settings file did not escape; the
  // page reads that and stores it again as the plain list.
  const order = ['host:fpptests-4', 'uuid:M1-fpptests-3', 'uuid:M1-fpptests-1', 'uuid:M1-fpptests-2'];
  setSettingInFile('MultiSyncDisplayOrder', JSON.stringify({ order }));
  await openMultisync(page);
  const saved = ['fpptests-4', 'fpptests-3', 'fpptests-1', 'fpptests-2'];
  await expect.poll(() => hostnames(page)).toEqual(saved);
  expect(stored()).toBe(`MultiSyncDisplayOrder = "${order.join('|')}"`);
  await openMultisync(page);
  await expect.poll(() => hostnames(page)).toEqual(saved);

  const cleared = page.waitForResponse((r) => r.url().includes('/api/settings/MultiSyncDisplayOrder') && r.request().method() === 'PUT');
  await page.locator('#clearDisplayOrderBtn').click();
  expect((await cleared).ok()).toBe(true);
  await expect(page.locator('#clearDisplayOrderBtn')).toBeHidden();
  await expect(page.locator('#sortBySavedOrderBtn')).toBeHidden();
  const byName = ['fpptests-1', 'fpptests-2', 'fpptests-3', 'fpptests-4'];
  await expect.poll(() => hostnames(page)).toEqual(byName);
  await openMultisync(page);
  await expect.poll(() => hostnames(page)).toEqual(byName);
});

test('a dragged order stays when columns are hidden, and after leaving reorder mode, and is what Save stores', async ({ page }) => {
  // Regression: 230d35ee2 (#3507).  A drag only moved the rows on the page.  A
  // narrower window hides columns, for which bootstrap-table draws the rows
  // again by itself: back in the order by hostname, which Save then stored.
  await clear(page);
  await openMultisync(page);
  expect(await headingSorted(page)).toEqual(['hostname ascending']);
  const ticked = page.locator('#fppSystems tr.systemRow', { hasText: 'fpptests-3' }).locator('input.multisyncRowCheckbox');
  await ticked.check();
  await page.locator('#reorderModeBtn').click();
  await dragBelow(page, 'fpptests-1', 'fpptests-3');
  const dragged = ['fpptests-2', 'fpptests-3', 'fpptests-1', 'fpptests-4'];
  expect(await hostnames(page)).toEqual(dragged);

  // The heading goes and the rows are drawn again in one go.
  const ipColumn = page.locator('#fppSystemsTable thead th[data-field="ipaddress"]');
  await page.setViewportSize({ width: 900, height: 1000 });
  await expect(ipColumn).toHaveCount(0);
  expect(await hostnames(page)).toEqual(dragged);

  // A second drag starts from the first one's order.
  await dragBelow(page, 'fpptests-3', 'fpptests-4');
  const again = ['fpptests-2', 'fpptests-1', 'fpptests-4', 'fpptests-3'];
  expect(await hostnames(page)).toEqual(again);
  expect(await headingSorted(page), 'no heading claims a sort').toEqual([]);

  // Left without saving: still there when a status update draws the rows, and
  // when the columns come back.
  await page.locator('#reorderModeBtn').click();
  await page.evaluate(() => (window as any).safeInitBody((window as any).$('#fppSystemsTable')));
  expect(await hostnames(page)).toEqual(again);
  await page.setViewportSize({ width: 1600, height: 1000 });
  await expect(ipColumn).toHaveCount(1);
  expect(await hostnames(page)).toEqual(again);

  expect(await saveOrder(page))
    .toBe('MultiSyncDisplayOrder = "uuid:M1-fpptests-2|uuid:M1-fpptests-1|host:fpptests-4|uuid:M1-fpptests-3"');
  expect(await hostnames(page)).toEqual(again);
  await expect(page.locator('#fppSystems input.multisyncRowCheckbox:checked')).toHaveCount(1);
  await expect(ticked).toBeChecked();
});

test("a row dropped before the table's own redraw after loading stays where it was dropped", async ({ page }) => {
  // Regression: 230d35ee2 (#3507).  The filter controls run a search 500 ms after
  // they are built, which draws the rows again.  A row dropped before that went
  // back to its place by hostname: the test of the saved order above failed on
  // computers where its drag was done by then.
  const drawAgain = await holdFilterSearch(page);
  await clear(page);
  await openMultisync(page);
  await page.locator('#reorderModeBtn').click();
  await dragBelow(page, 'fpptests-1', 'fpptests-2');
  const dragged = ['fpptests-2', 'fpptests-1', 'fpptests-3', 'fpptests-4'];
  expect(await hostnames(page)).toEqual(dragged);
  await drawAgain();
  expect(await hostnames(page)).toEqual(dragged);
});

test('a heading sorts after a drag, and Save stores that order and leaves it on the page', async ({ page }) => {
  // Regression: 230d35ee2 (#3507).  Save stored the order of a sorted column and
  // then put the rows in the order fppd had listed them.
  const drawAgain = await holdFilterSearch(page);
  await clear(page);
  // fppd lists them in an order that is neither by name nor by address.
  await openMultisync(page, [SYSTEMS[2], SYSTEMS[0], SYSTEMS[3], SYSTEMS[1]]);
  await drawAgain();
  await page.locator('#reorderModeBtn').click();
  await dragBelow(page, 'fpptests-1', 'fpptests-2');
  await page.locator('#reorderModeBtn').click();
  expect(await hostnames(page)).toEqual(['fpptests-2', 'fpptests-1', 'fpptests-3', 'fpptests-4']);

  const heading = page.locator('#fppSystemsTable thead th[data-field="ipaddress"] .sortable');
  await heading.click();
  expect(await hostnames(page)).toEqual(['fpptests-1', 'fpptests-2', 'fpptests-3', 'fpptests-4']);
  await heading.click();
  const down = ['fpptests-4', 'fpptests-3', 'fpptests-2', 'fpptests-1'];
  expect(await hostnames(page)).toEqual(down);
  expect(await headingSorted(page)).toEqual(['ipaddress descending']);

  expect(await saveOrder(page))
    .toBe('MultiSyncDisplayOrder = "host:fpptests-4|uuid:M1-fpptests-3|uuid:M1-fpptests-2|uuid:M1-fpptests-1"');
  expect(await hostnames(page)).toEqual(down);
  await page.setViewportSize({ width: 900, height: 1000 });
  await expect(page.locator('#fppSystemsTable thead th[data-field="ipaddress"]')).toHaveCount(0);
  expect(await hostnames(page)).toEqual(down);
  expect(await headingSorted(page)).toEqual([]);
});

test('Saved Order brings the saved order back in reorder mode too', async ({ page }) => {
  // Regression: 230d35ee2 (#3507).  After a drag in reorder mode, Saved Order left
  // the rows as they were dragged: the next status update put the drag back.
  const drawAgain = await holdFilterSearch(page);
  await page.request.put('/api/settings/MultiSyncDisplayOrder', {
    data: 'uuid:M1-fpptests-2|uuid:M1-fpptests-1|uuid:M1-fpptests-3|host:fpptests-4', headers: { 'Content-Type': 'text/plain' },
  });
  await openMultisync(page);
  const saved = ['fpptests-2', 'fpptests-1', 'fpptests-3', 'fpptests-4'];
  await expect.poll(() => hostnames(page)).toEqual(saved);
  await page.locator('#reorderModeBtn').click();
  await dragBelow(page, 'fpptests-2', 'fpptests-3');
  expect(await hostnames(page)).toEqual(['fpptests-1', 'fpptests-3', 'fpptests-2', 'fpptests-4']);
  await page.locator('#sortBySavedOrderBtn').click();
  // As a status update does.
  await page.evaluate(() => (window as any).safeInitBody((window as any).$('#fppSystemsTable')));
  expect(await hostnames(page)).toEqual(saved);

  // The button made a new table.  The searches of both are still to come, and
  // the old one must not draw the dragged order over it.
  await page.evaluate(() => {
    const w = window as any;
    w.drawn = [];
    w.$('#fppSystemsTable').on('post-body.bs.table', () => w.drawn.push(
      [...document.querySelectorAll('#fppSystems tr.systemRow span[id^="fpp_"]')].map((e) => e.textContent!.trim()).join()));
  });
  await drawAgain();
  expect(await page.evaluate(() => [...new Set((window as any).drawn)])).toEqual([saved.join()]);
});

test('systems a filter hides keep their places when the others are dragged and saved', async ({ page }) => {
  // Regression: 230d35ee2 (#3507).  Save left out the systems a filter hid, so
  // they came last when the page was next opened.
  await clear(page);
  await openMultisync(page, [SYSTEMS[3], SYSTEMS[2], SYSTEMS[1], SYSTEMS[0]]);
  const filter = page.locator('#fppSystemsTable thead input.bootstrap-table-filter-control-ipaddress');
  await filter.pressSequentially('192.168.0.2');
  await expect(page.locator('#fppSystems tr.systemRow')).toHaveCount(3);
  await page.locator('#reorderModeBtn').click();
  await dragBelow(page, 'fpptests-2', 'fpptests-4');
  expect(await hostnames(page)).toEqual(['fpptests-3', 'fpptests-4', 'fpptests-2']);
  // fpptests-1, hidden, was first.
  expect(await saveOrder(page))
    .toBe('MultiSyncDisplayOrder = "uuid:M1-fpptests-1|uuid:M1-fpptests-3|host:fpptests-4|uuid:M1-fpptests-2"');
  expect(await hostnames(page)).toEqual(['fpptests-3', 'fpptests-4', 'fpptests-2']);
  await filter.fill('');
  await filter.press('Backspace');
  await expect.poll(() => hostnames(page)).toEqual(['fpptests-1', 'fpptests-3', 'fpptests-4', 'fpptests-2']);
});

test('warnings stay under their own system when rows are dragged', async ({ page }) => {
  // Regression: 230d35ee2 (#3507).  A drag moved only the system's own row: one
  // dropped under a system with a warning came between the two.
  const [b, c] = ['192.0.2.21', '192.0.2.22'];
  await clear(page);
  await openMultiSyncPage(page, {
    systems: [fppSystem(LOCAL, 'fpptests-a'), fppSystem(b, 'fpptests-b'), fppSystem(c, 'fpptests-c')],
    status: (ips) => Object.fromEntries(ips.map((ip) => [ip, fppStatus({ warnings: ip === b ? ['Warning of b'] : [] })])),
  });
  // Every row has an empty one until its status is in.
  await expect(page.locator('#fppSystems tr.warning-row:visible')).toHaveText([/Warning of b/]);
  const shown = () => page.locator('#fppSystems > tr:visible').evaluateAll((rows) => rows.map((r) =>
    r.classList.contains('systemRow') ? r.querySelector('span[id^="fpp_"]')!.textContent!.trim() : 'warning'));
  expect(await shown()).toEqual(['fpptests-a', 'fpptests-b', 'warning', 'fpptests-c']);
  const order = ['fpptests-b', 'warning', 'fpptests-a', 'fpptests-c'];
  await page.locator('#reorderModeBtn').click();
  await dragBelow(page, 'fpptests-a', 'fpptests-b');
  expect(await shown()).toEqual(order);
  expect(await saveOrder(page)).toBe('MultiSyncDisplayOrder = "uuid:M1-fpptests-b|uuid:M1-fpptests-a|uuid:M1-fpptests-c"');
  expect(await shown()).toEqual(order);
});
