import { test, expect } from './fixtures';
import { container } from './container';

// Channel Inputs' E1.31 / ArtNet table: what a row takes follows its type.

test.skip(!container, 'changes the player\'s input config');

const URL = '/api/channel/output/universeInputs';
let before: string | null = null;
test.beforeEach(async ({ request }) => {
  const r = await request.get(URL);
  before = r.ok() ? await r.text() : null;
});
test.afterEach(async ({ request }) => {
  await request.post(URL, { data: Buffer.from(before ?? '{"channelInputs": []}') });
});

// Regression: fpp 8e8d2441f.
test('an input changed to ArtNet can be given universe 0', async ({ page, request }) => {
  // The type had no change handler: the universe box kept E1.31's minimum of
  // 1, and the browser stopped the save, until the page was loaded again.
  const universe = (id: number, type: number, startChannel: number) => ({
    active: 1, description: `fpp-tests ${id}`, id, startChannel, universeCount: 1, channelCount: 512, type, address: '', priority: 0,
  });
  // Not enabled: fppd would open the ArtNet port, and keep it for the specs after this.
  const put = await request.post(URL, { data: { channelInputs: [{
    type: 'universes', enabled: 0, startChannel: 1, channelCount: -1, timeout: 1000,
    universes: [universe(7201, 0, 1), universe(0, 2, 513)],
  }] } });
  expect(put.ok(), await put.text()).toBe(true);

  await page.goto('/channelinputs.php');
  const rows = page.locator('#tblUniversesBody > tr');
  await expect(rows).toHaveCount(2, { timeout: 15_000 });
  const universeBox = (i: number) => rows.nth(i).locator('input.txtUniverse');
  await rows.nth(0).locator('select.universeType').selectOption('2');
  await universeBox(0).fill('0');
  // The control: E1.31 has no universe 0.
  await rows.nth(1).locator('select.universeType').selectOption('0');
  await expect(universeBox(1)).toHaveValue('1');
  await page.locator('#frmUniverses input[value="Save"]:not(.Zebra_Pin_Clone *)').click();
  await expect.poll(async () => (await (await request.get(URL)).json()).channelInputs[0].universes
    .map((u: any) => [u.type, u.id]), { timeout: 15_000 }).toEqual([[2, 0], [0, 1]]);
});
