import { test, expect } from './fixtures';
import type { APIRequestContext, Page } from '@playwright/test';

// Display Testing while fppd does not answer: it is restarting, or too slow.
// api/testmode then says null.  The suite's fppd keeps running; the page is
// given null, and "Not Running" as its status, for as long as the test says.
// What is not checked: a real fppd that is stopped or hangs.

const testmode = async (request: APIRequestContext) => (await (await request.get('/api/testmode')).json()) ?? {};

// Stands between the page and fppd.  While it is away the page gets no test
// state.
async function standIn(page: Page) {
  const fppd = { away: false, asked: 0, sent: [] as string[] };
  await page.route('**/api/testmode', (route) => {
    fppd.asked++;
    return fppd.away ? route.fulfill({ json: null }) : route.continue();
  });
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().endsWith('/api/command')) fppd.sent.push(JSON.parse(r.postData() ?? '{}').command);
  });
  return fppd;
}

const start = async (request: APIRequestContext) => {
  await request.post('/api/command', { data: { command: 'Test Start', args: ['700', 'RGB Chase', '1-150', 'R-G-B-None'] } });
  await expect.poll(async () => (await testmode(request)).enabled).toBe(1);
};

test.afterEach(async ({ page, request }) => {
  await page.goto('about:blank');
  await expect.poll(async () => {
    await request.post('/api/command', { data: { command: 'Test Stop', args: [] } });
    return (await testmode(request)).enabled ?? 0;
  }).toBe(0);
});

test('a running test is shown once fppd answers, if it did not when the page opened', async ({ page, request }) => {
  // Regression: 1a8411a4f.  The page read "enabled" of the null and
  // stopped there: Enable Test Mode stayed unticked over a running test.
  const fppd = await standIn(page);
  await start(request);
  fppd.away = true;
  await page.goto('/testing.php');
  // It asks again while it gets no answer.
  await expect.poll(() => fppd.asked, { timeout: 15_000 }).toBeGreaterThan(2);
  await expect(page.locator('#testModeEnabled')).not.toBeChecked();
  await expect(page.locator('#groupName option').first()).toBeAttached();

  fppd.away = false;
  await expect(page.locator('#testModeEnabled')).toBeChecked({ timeout: 15_000 });
  // With its settings, as when fppd answers at once.
  await expect(page.locator('#RGBChase-RGBN')).toBeChecked();
  await expect(page.locator('#testModeCycleMS')).toHaveValue('700');
  expect(fppd.sent, 'showing the test sent a command').toEqual([]);
  expect((await testmode(request)).enabled).toBe(1);
});

test('what was changed before fppd answered stays as it is', async ({ page, request }) => {
  // Regression: 1a8411a4f.  The running test shows late, and must not
  // take back what the user has set meanwhile.
  const fppd = await standIn(page);
  await start(request);
  fppd.away = true;
  await page.goto('/testing.php');
  await expect.poll(() => fppd.asked, { timeout: 15_000 }).toBeGreaterThan(1);
  await page.locator('#testModeStartChannel').fill('31');
  await page.locator('#RGBCycle-RGBA').check();

  fppd.away = false;
  await expect(page.locator('#testModeEnabled')).toBeChecked({ timeout: 15_000 });
  await expect(page.locator('#testModeStartChannel')).toHaveValue('31');
  await expect(page.locator('#RGBCycle-RGBA')).toBeChecked();
  expect(fppd.sent).toEqual([]);
});

test('Enable Test Mode is unticked when fppd comes back without the test', async ({ page, request }) => {
  // Regression: 1a8411a4f.  A restarted fppd tests nothing, but the box
  // stayed ticked: the page only read the state when it opened.
  const fppd = await standIn(page);
  // Without fppd's WebSocket the page polls for the status, every few seconds.
  await page.routeWebSocket(/fppdws/, (ws) => ws.close());
  await page.route(/\/api\/system\/status(\?|$)/, async (route) => {
    const r = await route.fetch();
    const json = await r.json();
    if (fppd.away) Object.assign(json, { fppd: 'Not Running', status_name: 'stopped' });
    await route.fulfill({ response: r, json });
  });
  await start(request);
  await page.goto('/testing.php');
  await expect(page.locator('#testModeEnabled')).toBeChecked();

  fppd.away = true;
  await page.waitForFunction(() => (window as any).lastStatusJSON?.fppd === 'Not Running', null, { timeout: 15_000 });
  await request.post('/api/command', { data: { command: 'Test Stop', args: [] } });
  await expect.poll(async () => (await testmode(request)).enabled ?? 0).toBe(0);
  await expect(page.locator('#testModeEnabled'), 'fppd has not said anything yet').toBeChecked();

  fppd.away = false;
  await expect(page.locator('#testModeEnabled')).not.toBeChecked({ timeout: 15_000 });
  expect(fppd.sent).toEqual([]);
});

test('Enable Test Mode is unticked if fppd restarted while the browser tab was hidden', async ({ page, request }) => {
  // Regression: 1a8411a4f.  A hidden page follows no status, so it never sees fppd
  // gone: only that the test is.
  const fppd = await standIn(page);
  await start(request);
  await page.goto('/testing.php');
  await expect(page.locator('#testModeEnabled')).toBeChecked();
  await page.waitForFunction(() => !!(window as any).lastStatusJSON?.testMode, null, { timeout: 15_000 });
  await request.post('/api/command', { data: { command: 'Test Stop', args: [] } });
  await expect(page.locator('#testModeEnabled')).not.toBeChecked({ timeout: 15_000 });

  // And ticked again when the test is, from another browser.
  await start(request);
  await expect(page.locator('#testModeEnabled')).toBeChecked({ timeout: 15_000 });
  expect(fppd.sent).toEqual([]);
});

test('the model groups are listed once fppd answers', async ({ page }) => {
  // Regression: 1a8411a4f.  The list stayed empty, and the page said there
  // are no groups.
  const fppd = await standIn(page);
  fppd.away = true;
  // Apache can answer 503 for a while after fppd is back.
  let busy = 2;
  await page.route(/\/api\/models\?groups=true/, (route) => (fppd.away || busy-- > 0
    ? route.fulfill({ status: 503, body: 'Service Unavailable' })
    : route.fulfill({ json: [{ Name: 'fpp-tests-late', DisplayName: 'fpp-tests late', MemberCount: 1 }] })));
  await page.goto('/testing.php');
  await expect(page.locator('#groupNone')).toBeVisible();
  // The tab has been used: what is set there stays, but the list still comes.
  await page.locator('#RGBCycle-RGBA').check();

  fppd.away = false;
  await expect(page.locator('#groupName option', { hasText: 'fpp-tests late' })).toHaveCount(1, { timeout: 15_000 });
  await expect(page.locator('#groupName')).toBeEnabled();
  await expect(page.locator('#groupNone')).toBeHidden();
  await expect(page.locator('#RGBCycle-RGBA')).toBeChecked();
});

test('a channel range typed before the model groups are listed stays', async ({ page, request }) => {
  // Regression: 1a8411a4f.  After a reload, the group a running test was
  // started for is picked again.  The list of groups can come late now, and
  // must not take back what has been typed by then.
  const groups = { away: false };
  await page.route(/\/api\/models\?groups=true/, (route) => {
    return groups.away ? route.fulfill({ status: 503, body: 'Service Unavailable' })
      : route.fulfill({ json: [{ Name: 'fpp-tests-late', DisplayName: 'fpp-tests late', MemberCount: 1 }] });
  });
  await page.route(/\/api\/models\/fpp-tests-late\/channels$/, (route) => route.fulfill({ json: {
    Name: 'fpp-tests-late', PixelCount: 50, Ranges: [[1, 150]], ChannelCount: 150, SingleColor: false, RGBW: false } }));
  await start(request);
  await page.addInitScript(() => {
    if (location.protocol.startsWith('http')) sessionStorage.setItem('fppTestGroup', 'fpp-tests-late');
  });
  const group = page.locator('#groupName');
  const listed = group.locator('option', { hasText: 'fpp-tests late' });

  // The list comes late and nothing was touched: the group is shown.
  groups.away = true;
  await page.goto('/testing.php');
  await expect(page.locator('#testModeEnabled')).toBeChecked();
  await expect(page.locator('#groupNone')).toBeVisible();
  groups.away = false;
  await expect(group.locator('option:checked')).toHaveText('fpp-tests late', { timeout: 15_000 });
  await expect(page.locator('#testModeEndChannel')).toHaveValue('150');

  groups.away = true;
  await page.goto('about:blank');
  await start(request);
  await page.goto('/testing.php');
  await expect(page.locator('#testModeEnabled')).toBeChecked();
  await expect(page.locator('#groupNone')).toBeVisible();
  await page.locator('#testModeStartChannel').fill('31');
  await expect.poll(async () => (await testmode(request)).channelSet).toMatch(/^31-/);
  const range = (await testmode(request)).channelSet;
  groups.away = false;
  await expect(listed).toHaveCount(1, { timeout: 15_000 });
  await page.waitForFunction(() => (window as any).jQuery.active === 0);
  await expect(page.locator('#testModeStartChannel')).toHaveValue('31');
  await expect(group).toHaveValue('');
  // So the next change tests that range too.
  await page.locator('#RGBCycle-RGBA').check();
  await expect.poll(async () => (await testmode(request)).mode).toBe('RGBCycle');
  expect((await testmode(request)).channelSet).toBe(range);
});

test('the user\'s own Channel Fader test is not filled in to the Channel Testing tab', async ({ page }) => {
  // Regression: 1a8411a4f.  A test that was running when the page opened is
  // filled in late.  This one is not: it was started on the page since.
  const fppd = await standIn(page);
  fppd.away = true;
  await page.goto('/testing.php');
  const mode = page.locator('#tab-channels input[type="radio"]:checked');
  const [pattern, speed] = [await mode.inputValue(), await page.locator('#testModeCycleMS').inputValue()];
  await page.locator('#tab-dmx-tab').click();
  const started = page.waitForResponse((r) => r.url().endsWith('/api/command'));
  await page.locator('#dmxTestEnabled').check();
  await started;

  fppd.away = false;
  await page.waitForFunction(() => !(window as any).testStateUnknown, null, { timeout: 15_000 });
  await expect(page.locator('#dmxTestEnabled')).toBeChecked();
  await page.locator('#tab-channels-tab').click();
  await expect(page.locator('#channelTestTakeover')).toBeVisible();
  await expect(mode).toHaveValue(pattern);
  await expect(page.locator('#testModeCycleMS')).toHaveValue(speed);
  expect(fppd.sent).toEqual(['Test Start']);
});

test('switching tabs while fppd does not answer keeps the page working', async ({ page, request }) => {
  // Regression: 1a8411a4f.  Each tab reads the state again, and threw on
  // the null as well.
  const fppd = await standIn(page);
  await page.goto('/testing.php');
  await expect(page.locator('#testModeEnabled')).not.toBeChecked();
  fppd.away = true;
  const asked = fppd.asked;
  await page.locator('#tab-dmx-tab').click();
  await expect.poll(() => fppd.asked).toBeGreaterThan(asked);
  await start(request);
  fppd.away = false;
  await expect(page.locator('#dmxTestTakeover')).toBeVisible({ timeout: 15_000 });
  await page.locator('#tab-channels-tab').click();
  await expect(page.locator('#testModeEnabled')).toBeChecked();
});

test('a state from before the user started a test does not untick the box', async ({ page, request }) => {
  // Regression: 1a8411a4f.  The state is read again by itself now; an
  // answer that is older than the user's Test Start is not used.
  const fppd = await standIn(page);
  fppd.away = true;
  await page.goto('/testing.php');
  // The page waits for the first answer, and would hang if that were held.
  await expect.poll(() => fppd.asked, { timeout: 15_000 }).toBeGreaterThan(1);
  let release = () => {};
  const held = new Promise<void>((r) => { release = r; });
  let waiting = 0;
  await page.route('**/api/testmode', async (route) => {
    waiting++;
    if (waiting > 1) return route.continue();
    await held;
    await route.fulfill({ json: { enabled: 0 } });
  });
  await expect.poll(() => waiting, { timeout: 15_000 }).toBe(1);
  const started = page.waitForResponse((r) => r.url().endsWith('/api/command'));
  await page.locator('#testModeEnabled').check();
  await started;
  // Any change of the box back to unticked would be seen here.
  await page.evaluate(() => {
    const w = window as any;
    const apply = w.ApplyTestOwnership;
    w.fppTestsApplied = [];
    w.ApplyTestOwnership = (on: boolean) => { w.fppTestsApplied.push(on); apply(on); };
  });
  release();
  await expect.poll(() => page.evaluate(() => (window as any).fppTestsApplied), { timeout: 15_000 }).toEqual([true]);
  await expect(page.locator('#testModeEnabled')).toBeChecked();
  expect(fppd.sent).toEqual(['Test Start']);
  expect((await testmode(request)).enabled).toBe(1);
});
