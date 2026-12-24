import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { container } from './container';

// What the E1.31 / ArtNet / DDP tab of Channel Outputs refuses to save: a
// number no such output can have.  Saved, it would be a universe fppd drops
// or sends somewhere else, found when the props stay dark.

test.skip(!container, "changes the player's output config");

const URL = '/api/channel/output/universeOutputs';
const E131_UNICAST = 1;
const config = () => ({ channelOutputs: [{ type: 'universes', enabled: 1, interface: 'eth0', threaded: 1, startChannel: 1,
  channelCount: -1, universes: [{ active: 1, description: 'fpp-tests limits', id: 10, startChannel: 1, universeCount: 1,
    channelCount: 510, type: E131_UNICAST, address: '192.0.2.5', priority: 100, monitor: 0, deDuplicate: 0 }] }] });
const stored = async (request: APIRequestContext) => (await (await request.get(URL)).json()).channelOutputs[0].universes[0];

let before: string | null = null;
test.beforeEach(async ({ request }) => {
  const r = await request.get(URL);
  before = r.ok() ? await r.text() : null;
});
test.afterEach(async ({ request }) => {
  await request.post(URL, { data: Buffer.from(before && !before.includes('File not found') ? before : '{"channelOutputs": []}') });
});

const FIELDS: [string, string, string, string][] = [
  // field, a value too large, the largest that is taken, its key when saved
  ['txtUniverse', '64000', '63999', 'id'],
  ['txtSize', '513', '512', 'channelCount'],
  ['txtPriority', '10000', '9999', 'priority'],
  ['txtSyncUniverse', '64000', '63999', 'syncUniverse'],
];

for (const [field, bad, good, key] of FIELDS) {
  test(`an E1.31 output with ${field} ${bad} is not saved, and ${good} is`, async ({ page, request }) => {
    expect((await request.post(URL, { data: config() })).ok()).toBe(true);
    const first = await stored(request);
    const said: string[] = [];
    page.on('dialog', (d) => { said.push(d.message()); return d.accept(); });
    let posts = 0;
    page.on('request', (r) => { if (r.method() === 'POST' && r.url().includes('universeOutputs')) posts++; });
    await page.goto('/channeloutputs.php');
    await page.locator('#tab-e131-tab').click();
    const input = page.locator(`[id="${field}[0]"]`);
    await expect(page.locator('[id="txtUniverse[0]"]')).toHaveValue('10', { timeout: 15_000 });
    const save = page.locator('#frmUniverses input[value="Save"]:not(.Zebra_Pin_Clone *)');

    // Set as a paste past the field's own maximum leaves it.  The browser
    // stops this Save at the field; the page's own check, which every other
    // way to save goes through, refuses it too and empties the field.
    await input.evaluate((el: HTMLInputElement, v) => { el.value = v; }, bad);
    await save.click();
    expect(await input.evaluate((el: HTMLInputElement) => el.value)).toBe(bad);
    expect(await page.evaluate(() => !!(window as any).validateUniverseData())).toBe(false);
    expect(said.join()).toContain(`${bad} is not between`);
    expect(said.join()).toContain(`and ${good}`);
    await expect(input).toHaveValue('');
    await expect(input).toHaveCSS('border-top-color', 'rgb(255, 0, 0)');
    expect(posts, 'nothing was sent').toBe(0);
    expect(await stored(request)).toEqual(first);

    await input.evaluate((el: HTMLInputElement, v) => { el.value = v; }, good);
    await save.click();
    await expect.poll(async () => Number((await stored(request))[key]), { timeout: 5_000 }).toBe(Number(good));
  });
}
