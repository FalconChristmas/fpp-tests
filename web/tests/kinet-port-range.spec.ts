import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { container } from './container';

// A KiNet output on the E1.31 / ArtNet / DDP tab of Channel Outputs
// (co-universes.php): its id is the first of the ports it sends to, one per
// universe, and a KiNet port is one byte.

test.skip(!container, "changes the player's output config");

const config = (type: number, id: number, universeCount: number) => ({ channelOutputs: [{ type: 'universes', enabled: 1,
  interface: 'eth0', threaded: 1, startChannel: 1, channelCount: -1, universes: [{ active: 1, description: 'fpp-tests kinet',
    id, startChannel: 1, universeCount, channelCount: 100, type, address: '192.0.2.5', priority: 0, monitor: 0, deDuplicate: 0 }] }] });

const stored = async (request: APIRequestContext) =>
  (await (await request.get('/api/channel/output/universeOutputs')).json()).channelOutputs[0].universes[0];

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

for (const [name, type] of [['V1', 6], ['V2', 7]] as const) {
  test(`KiNet ${name} universes whose ports run past 255 are not saved`, async ({ page, request }) => {
    // Regression: e5cd9a5eb.  The page saved them, and fppd then sent fewer
    // universes than the page showed.
    expect((await request.post('/api/channel/output/universeOutputs', { data: config(type, 10, 10) })).ok()).toBe(true);
    const said: string[] = [];
    page.on('dialog', (d) => { said.push(d.message()); return d.accept(); });
    await page.goto('/channeloutputs.php');
    await page.locator('#tab-e131-tab').click();
    const row = page.locator('#tblUniversesBody > tr').first();
    const id = row.locator('input.txtUniverse');
    await expect(id).toHaveValue('10', { timeout: 15_000 });
    const save = page.locator('#frmUniverses input[value="Save"]:not(.Zebra_Pin_Clone *)');

    // 246-255: the last ten ports there are.
    await id.fill('246');
    await id.dispatchEvent('change');
    await save.click();
    await expect.poll(async () => (await stored(request)).id, { timeout: 5_000 }).toBe(246);
    expect(said).toEqual([]);

    // 247-256: one too many.
    await id.fill('247');
    await id.dispatchEvent('change');
    await save.click();
    await expect.poll(() => said.join()).toContain('is not between 0 and 246');
    expect((await stored(request)).id).toBe(246);
  });
}
