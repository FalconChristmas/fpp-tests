import { test, expect } from './fixtures';

// Display Testing's Multisync box: ticked, the Test Start and Test Stop the
// page sends carry multisyncCommand true, so the remotes are tested too.

// The page goes first: it can still have a Test Start to send, and a test left
// running ticks the boxes of the next page that opens.
test.afterEach(async ({ page, request }) => {
  await page.goto('about:blank');
  await expect.poll(async () => {
    await request.post('/api/command', { data: { command: 'Test Stop', args: [] } });
    return (await (await request.get('/api/testmode')).json())?.enabled ?? 0;
  }).toBe(0);
});

test('with Multisync ticked, the Test Start and Test Stop the page sends are multisync commands', async ({ page }) => {
  // Regression: 2cf4d6a6e.  The page asked jQuery whether the box was
  // is('checked'), a tag name, which no element has: the answer was always
  // false and the remotes were never tested.
  // Also 0ca0fbb49: the box is #multisyncEnabled and asked with ':checked';
  // the page had one place still reading the old id.
  const sent: any[] = [];
  await page.route('**/api/command', (route) => {
    if (route.request().method() === 'POST') sent.push(JSON.parse(route.request().postData() ?? '{}'));
    return route.continue();
  });
  await page.goto('/testing.php');
  await expect(page.locator('#testModeEnabled')).toBeAttached({ timeout: 15_000 });
  await page.locator('#testModeStartChannel').fill('1');
  await page.locator('#testModeEndChannel').fill('150');
  await page.locator('#multisyncEnabled').check();
  await page.locator('#testModeEnabled').check();
  await expect.poll(() => sent.filter((c) => c.command === 'Test Start').length, { timeout: 10_000 }).toBeGreaterThan(0);
  await page.locator('#testModeEnabled').uncheck();
  await expect.poll(() => sent.filter((c) => c.command === 'Test Stop').length, { timeout: 10_000 }).toBeGreaterThan(0);
  for (const c of sent.filter((c) => /^Test (Start|Stop)$/.test(c.command))) {
    expect(c.multisyncCommand, `${c.command} not sent to the remotes`).toBe(true);
  }
});

test('with Multisync ticked, changing the model while testing stops the test on the remotes too', async ({ page }) => {
  // Regression: f99a5bea3.  The Test Stop the page sends when the model
  // changes under a running test asked is('checked') too (2cf4d6a6e fixed
  // the Start and the unticked Stop), so the remotes kept testing the old
  // range.
  const sent: any[] = [];
  await page.route('**/api/command', (route) => {
    if (route.request().method() === 'POST') sent.push(JSON.parse(route.request().postData() ?? '{}'));
    return route.continue();
  });
  await page.goto('/testing.php');
  await expect(page.locator('#testModeEnabled')).toBeAttached({ timeout: 15_000 });
  await page.locator('#testModeStartChannel').fill('1');
  await page.locator('#testModeEndChannel').fill('150');
  await page.locator('#multisyncEnabled').check();
  await page.locator('#testModeEnabled').check();
  await expect.poll(() => sent.filter((c) => c.command === 'Test Start').length, { timeout: 10_000 }).toBeGreaterThan(0);
  expect(sent.filter((c) => c.command === 'Test Stop'), 'no stop yet').toHaveLength(0);
  await page.locator('#modelName').selectOption({ index: 1 });
  await expect.poll(() => sent.filter((c) => c.command === 'Test Stop').length, { timeout: 10_000 }).toBeGreaterThan(0);
  for (const c of sent.filter((c) => c.command === 'Test Stop')) {
    expect(c.multisyncCommand, 'the model-change Test Stop not sent to the remotes').toBe(true);
  }
  // The page then starts the test again, for the model.
  await expect.poll(() => sent.filter((c) => c.command === 'Test Start').length, { timeout: 10_000 }).toBe(2);
});
