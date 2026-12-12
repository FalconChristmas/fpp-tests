import { test, expect } from './fixtures';

// Display Testing's Group Name list (Model Testing box): picking an xLights
// model group tests just its members' channels.  fppd's group list and each
// group's channels are answered in the browser here, and Test Start / Test
// Stop are caught there too, so nothing is tested on the player.
//
// Feature: a0df5bd50 (fpp, testing).

type Group = { Name: string; DisplayName?: string; MemberCount: number; Ranges: number[][];
  PixelCount?: number; SingleColor?: boolean; RGBW?: boolean; delay?: number; fail?: boolean };

const SMALL: Group = { Name: 'Small', MemberCount: 2, Ranges: [[1, 6], [13, 15]], PixelCount: 3 };
const RGBW: Group = { Name: 'Mixed', MemberCount: 3, Ranges: [[1, 6], [13, 15], [31, 32]], PixelCount: 5, RGBW: true, SingleColor: true };
// About 2.5KB of channel list: more than one MultiSync packet holds.
const BIG: Group = { Name: 'Big', MemberCount: 9,
  Ranges: Array.from({ length: 250 }, (_, i) => [1001 + 6 * i, 1003 + 6 * i]), PixelCount: 250 };

const setOf = (g: Group) => g.Ranges.map((r) => `${r[0]}-${r[1]}`).join(',');

async function mock(page: any, groups: Group[]) {
  await page.route((u: URL) => u.pathname.endsWith('/api/models') && u.searchParams.get('groups') === 'true',
    (r: any) => r.fulfill({ json: groups.map((g) => ({ Name: g.Name, DisplayName: g.DisplayName ?? g.Name, MemberCount: g.MemberCount })) }));
  await page.route(/\/api\/models\/[^/]+\/channels$/, async (r: any) => {
    const name = decodeURIComponent(new URL(r.request().url()).pathname.split('/').slice(-2)[0]);
    const g = groups.find((x) => x.Name === name);
    if (g?.delay) await new Promise((res) => setTimeout(res, g.delay));
    if (!g || g.fail) return r.fulfill({ status: 404, body: `Model not found: ${name}` });
    return r.fulfill({ json: { Name: g.Name, PixelCount: g.PixelCount ?? 0, Ranges: g.Ranges,
      ChannelCount: 0, SingleColor: !!g.SingleColor, RGBW: !!g.RGBW } });
  });
  const sent: any[] = [];
  await page.route('**/api/command', (r: any) => {
    if (r.request().method() !== 'POST') return r.continue();
    sent.push(JSON.parse(r.request().postData() ?? '{}'));
    return r.fulfill({ json: { Status: 'OK' } });
  });
  return sent;
}

async function open(page: any) {
  await page.goto('/testing.php');
  await expect(page.locator('#testModeEnabled')).toBeAttached({ timeout: 15_000 });
}

const starts = (sent: any[]) => sent.filter((c) => c.command === 'Test Start');

test('picking a group shows its span and tests just its ranges', async ({ page }) => {
  const sent = await mock(page, [SMALL, RGBW]);
  await open(page);
  await page.locator('#groupName').selectOption({ label: 'Mixed' });
  await expect(page.locator('#testModeStartChannel')).toHaveValue('1');
  await expect(page.locator('#testModeEndChannel')).toHaveValue('32');
  await expect(page.locator('#groupInfo')).toContainText('5 pixels in 3 members, 3 channel ranges');
  await expect(page.locator('#groupInfo')).toContainText('white channel of RGBW members is not tested');
  await expect(page.locator('#groupInfo')).toContainText('Single Channel patterns');
  await expect(page.locator('#channelsPerPixel')).toBeDisabled();
  await expect(page.locator('#channelsPerPixel')).toHaveValue('3');
  await expect(page.locator('#modelName')).toHaveValue('');
  await page.locator('#testModeEnabled').check();
  await expect.poll(() => starts(sent).length, { timeout: 10_000 }).toBeGreaterThan(0);
  expect(starts(sent).at(-1).args[2]).toBe(setOf(RGBW));
});

for (const [what, act] of [
  ['typing a start channel', async (page: any) => page.locator('#testModeStartChannel').fill('5')],
  ['picking a model', async (page: any) => page.locator('#modelName').selectOption({ index: 1 })],
  ['choosing -- Select a group --', async (page: any) => page.locator('#groupName').selectOption('')],
] as const) {
  test(`${what} leaves group mode`, async ({ page }) => {
    await mock(page, [SMALL]);
    await open(page);
    await page.locator('#groupName').selectOption({ label: 'Small' });
    await expect(page.locator('#channelsPerPixel')).toBeDisabled();
    await act(page);
    await expect(page.locator('#groupName')).toHaveValue('');
    await expect(page.locator('#channelsPerPixel')).toBeEnabled();
    await expect(page.locator('#modelName option[value=""]')).toHaveCount(0);
    await expect(page.locator('#groupInfo')).toBeHidden();
  });
}

test('a group too large for MultiSync is tested on this player only, with a note', async ({ page }) => {
  const sent = await mock(page, [SMALL, BIG]);
  await open(page);
  await page.locator('#multisyncEnabled').check();
  await page.locator('#groupName').selectOption({ label: 'Small' });
  await page.locator('#testModeEnabled').check();
  await expect.poll(() => starts(sent).length, { timeout: 10_000 }).toBeGreaterThan(0);
  expect(starts(sent).at(-1).multisyncCommand, 'the control: a small group goes to the remotes').toBe(true);
  await page.locator('#groupName').selectOption({ label: 'Big' });
  await expect.poll(() => starts(sent).at(-1).args[2], { timeout: 10_000 }).toBe(setOf(BIG));
  expect(starts(sent).at(-1).multisyncCommand).toBe(false);
  await expect(page.locator('#groupMultisyncNote')).toContainText('Remote players will not show this test');
});

test('a group none of whose channels this player outputs says so', async ({ page }) => {
  await mock(page, [{ Name: 'Far', MemberCount: 1, Ranges: [[8_000_000, 8_000_002]], PixelCount: 1 }]);
  await open(page);
  const local = await page.evaluate(() => (window as any).localChannelRanges.length);
  test.skip(!local, 'the player outputs no channels');
  await page.locator('#multisyncEnabled').uncheck();
  await page.locator('#groupName').selectOption({ label: 'Far' });
  await expect(page.locator('#groupMultisyncNote')).toContainText('None of its channels are output by this player');
});

test('a slow pick that fails sends nothing for it and goes back to the running group', async ({ page }) => {
  const sent = await mock(page, [SMALL, { Name: 'Broken', MemberCount: 1, Ranges: [[40, 42]], delay: 1500, fail: true }]);
  await open(page);
  await page.locator('#groupName').selectOption({ label: 'Small' });
  await page.locator('#testModeEnabled').check();
  await expect.poll(() => starts(sent).length, { timeout: 10_000 }).toBeGreaterThan(0);
  const before = sent.length;
  await page.locator('#groupName').selectOption({ label: 'Broken' });
  await expect(page.locator('.jGrowl-message', { hasText: 'Could not read the channels of group Broken' })).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('#groupName option:checked')).toHaveText('Small');
  expect(sent.slice(before).filter((c) => c.command === 'Test Start' && c.args[2] !== setOf(SMALL))).toEqual([]);
});

test('a running group test is shown again after a reload', async ({ page, request }) => {
  await mock(page, [SMALL]);
  // The test is really started, so api/testmode reports its channel set.
  await page.unroute('**/api/command');
  try {
    await open(page);
    await page.locator('#groupName').selectOption({ label: 'Small' });
    await page.locator('#testModeEnabled').check();
    await expect.poll(async () => (await (await request.get('/api/testmode')).json()).channelSet, { timeout: 10_000 }).toBe(setOf(SMALL));
    await page.reload();
    await expect(page.locator('#groupName option:checked')).toHaveText('Small', { timeout: 15_000 });
    await expect(page.locator('#channelsPerPixel')).toBeDisabled();
  } finally {
    await request.post('/api/command', { data: { command: 'Test Stop', args: [] } });
  }
});

test('with no model groups the list is disabled and says where groups come from', async ({ page }) => {
  await mock(page, []);
  await open(page);
  await expect(page.locator('#groupName')).toBeDisabled();
  await expect(page.locator('#groupName')).toHaveText('-- No model groups --');
  await expect(page.locator('#groupNone a[href="pixeloverlaymodels.php"]')).toBeVisible();
});

test('a group name with + or a space is escaped when its channels are asked for', async ({ page }) => {
  // The name goes to fppd as /api/models/<name>/channels; unescaped, a '+'
  // would arrive as a space (the Apache side of this is
  // apache-escaped-model-names.spec.ts).
  const sent = await mock(page, [{ Name: 'a+b c', MemberCount: 1, Ranges: [[1, 3]], PixelCount: 1 }]);
  const asked: string[] = [];
  page.on('request', (r) => { if (r.url().includes('/channels')) asked.push(new URL(r.url()).pathname); });
  await open(page);
  await page.locator('#groupName').selectOption({ label: 'a+b c' });
  await expect(page.locator('#testModeEndChannel')).toHaveValue('3');
  expect(asked).toEqual(['/api/models/a%2Bb%20c/channels']);
  expect(starts(sent)).toEqual([]);
});
