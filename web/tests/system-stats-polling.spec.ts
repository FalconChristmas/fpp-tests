import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { answerUpdateCheck } from './standin-http';

// What System Stats asks the player for while it is open.  Regression:
// fpp#3476.  Every 5 s, seen or not, the page fetched the CPU figures and
// seven lists only to count them, five of them a recursive find on the player.
// Now the lists are read on load and once a minute, and a hidden tab polls
// nothing.

const LISTS = ['/api/playlists', '/api/schedule', ...['sequences', 'music', 'videos', 'effects', 'scripts'].map((d) => `/api/files/${d}`)];
const CPU = '/system-stats.php?cpu=1';

// Opens the page with its clock standing still but for runFor(), so the polls
// are due when the test says.  Returns the paths requested, in order, as the
// page goes on; `held` requests are the test's to answer later.
async function open(page: Page, held = 0) {
  const asked: string[] = [];
  page.on('request', (r) => {
    const url = new URL(r.url());
    // The header's update checks run once, 0.5 and 0.7 s after load, which in
    // the hidden-tab test is while the tab is hidden.
    if (/^\/api\/(system|plugin)\/updateStatus$/.test(url.pathname)) return;
    asked.push(url.pathname + (url.searchParams.has('cpu') ? url.search : ''));
  });
  await answerUpdateCheck(page);
  // The page's own health check pings the internet.
  await page.route('**/healthCheckSSE.php*', (r) => r.fulfill({ contentType: 'text/event-stream',
    body: `data: ${JSON.stringify({ id: 'done', summary: { pass: 0, warn: 0, fail: 0 } })}\n\n` }));
  await page.routeWebSocket('**/fppdws', () => {});
  await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
  await page.clock.pauseAt(new Date('2026-01-01T00:00:01Z'));
  await page.goto('/system-stats.php');
  // The first poll is a timer that another timer plans, so not runFor(0).
  await page.clock.runFor(10);
  await expect.poll(() => times(asked, CPU)).toBe(1);
  await answered(page, held);
  expect(lists(asked), 'the lists are read on load').toEqual(LISTS.map(() => 1));
  return asked;
}

const times = (asked: string[], path: string) => asked.filter((a) => a === path).length;
const lists = (asked: string[]) => LISTS.map((l) => times(asked, l));
// jQuery counts a request until its callbacks have run, and the next poll is
// planned in them.
const active = (page: Page): Promise<number> => page.evaluate(() => (window as any).jQuery.active);
const answered = (page: Page, held = 0) => expect.poll(() => active(page), 'requests still out').toBe(held);

// Lets the page's clock run to its next CPU readings, 5 s apart, each
// `settled` before the clock goes on: every request answered, unless told.
async function readings(page: Page, asked: string[], count: number, settled = () => answered(page)) {
  for (let i = 0; i < count; i++) {
    const before = times(asked, CPU);
    await page.clock.runFor(5000);
    await expect.poll(() => times(asked, CPU), 'CPU readings').toBe(before + 1);
    await settled();
  }
}

const setHidden = (page: Page, hidden: boolean) => page.evaluate((h) => {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => h });
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (h ? 'hidden' : 'visible') });
  document.dispatchEvent(new Event('visibilitychange'));
}, hidden);

// A CPU reading that comes 25 s after the last, the tab hidden meanwhile.
async function lateReading(page: Page, asked: string[]) {
  const before = times(asked, CPU);
  await setHidden(page, true);
  await page.clock.runFor(25_000);
  await answered(page);
  await setHidden(page, false);
  await page.clock.runFor(10);
  await expect.poll(() => times(asked, CPU), 'CPU readings').toBeGreaterThan(before);
  await answered(page);
}

// Answers the CPU readings with counters, as /proc/stat's, that went on by
// this much load (%) since the last.  `counters` is where they start: user,
// nice, system, idle, iowait.  Returns what sets the load and, if given, new
// counters to go on from.
async function routeCpu(page: Page, percent: number, counters = [0, 0, 0, 0, 0]) {
  let cpu = [...counters];
  await page.route('**/system-stats.php?cpu=1', (r) => {
    cpu[0] += percent;
    cpu[3] += 100 - percent;
    return r.fulfill({ json: { cpu, load: [0, 0, 0] } });
  });
  return (p: number, from?: number[]) => {
    percent = p;
    if (from) cpu = [...from];
  };
}

test('the library is counted on load and once a minute, not with every CPU reading', async ({ page }) => {
  const asked = await open(page);
  await readings(page, asked, 3);
  expect(lists(asked), 'list requests in the first 15 s').toEqual(LISTS.map(() => 1));
  await readings(page, asked, 9);
  expect(lists(asked), 'list requests after a minute').toEqual(LISTS.map(() => 2));
});

test('the status is asked for by fpp.js alone, not by the page as well', async ({ page }) => {
  const asked = await open(page);
  await readings(page, asked, 3);
  expect(times(asked, '/api/system/status'), 'status requests on load and in 15 s').toBe(4);
});

test('a hidden tab polls nothing, and catches up when it is seen again', async ({ page }) => {
  const asked = await open(page);
  await setHidden(page, true);
  const before = asked.length;
  await page.clock.runFor(61_000);
  await answered(page);
  expect(asked.slice(before), 'requests while hidden').toEqual([]);

  await setHidden(page, false);
  await page.clock.runFor(10);
  await expect.poll(() => times(asked, CPU)).toBe(2);
  await expect.poll(() => lists(asked)).toEqual(LISTS.map(() => 2));
});

test('a reading without CPU figures throws nothing, and the next one is still made', async ({ page }) => {
  let replies = 0;
  await page.route('**/system-stats.php?cpu=1', async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    if (++replies === 1) json.cpu = null;
    return route.fulfill({ response, json });
  });
  const asked = await open(page);
  await readings(page, asked, 2);
  // The fixture fails the test on an uncaught error, which is what a reading
  // without figures was before.
  await expect(page.locator('#cpuValue')).toHaveText(/^\d+%$/);
});

test('a slow list is not asked for again while it is out, though another list failed', async ({ page }) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/api/schedule', (r) => r.fulfill({ status: 500, json: {} }));
  await page.route('**/api/files/music?*', async (r) => { await held; await r.fulfill({ json: [] }); });
  const asked = await open(page, 1);
  // The slow list's own count is in here so that a second request for it is
  // what the failure shows.
  await readings(page, asked, 13, () => expect.poll(async () => ({
    slowListAskedFor: times(asked, '/api/files/music'), requestsOut: await active(page),
  }), 'the slow list is asked for once in 65 s').toEqual({ slowListAskedFor: 1, requestsOut: 1 }));
  // The control: once it is answered, the lists are read again a minute later.
  release();
  await answered(page);
  await readings(page, asked, 12);
  expect(times(asked, '/api/files/music')).toBe(2);
});

test('after a long gap the CPU gauge starts again from the load now', async ({ page }) => {
  const load = await routeCpu(page, 80);
  const asked = await open(page);
  const gauge = page.locator('#cpuValue');
  await expect(gauge).toHaveText('80%');
  load(0);
  await lateReading(page, asked);
  expect(await gauge.textContent(), 'the first reading back is only a baseline').toBe('80%');
  load(20);
  await readings(page, asked, 1);
  expect(await gauge.textContent(), 'the load now, with none of the old in it').toBe('20%');
});

test('when every CPU reading is late the gauge still moves', async ({ page }) => {
  const load = await routeCpu(page, 80);
  const asked = await open(page);
  const gauge = page.locator('#cpuValue');
  load(40);
  await lateReading(page, asked);
  expect(await gauge.textContent(), 'the first late reading is only a baseline').toBe('80%');
  await lateReading(page, asked);
  expect(await gauge.textContent(), 'the second moves it').toBe('40%');
});

// A reboot shortly after an earlier boot: one counter is lower than before and
// another is so much higher that the total still went up.
for (const { lower, before, after, during } of [
  { lower: 'idle', before: 80, after: [10, 0, 0, 0, 0], during: 100 },
  { lower: 'user', before: 20, after: [0, 0, 0, 10, 0], during: 0 },
]) {
  test(`after a reboot that left the ${lower} counter lower the CPU gauge starts again`, async ({ page }) => {
    const load = await routeCpu(page, before);
    const asked = await open(page);
    const gauge = page.locator('#cpuValue');
    await expect(gauge).toHaveText(`${before}%`);
    load(during, after);
    await readings(page, asked, 1);
    // Not 168% or -68%, which the difference across the reboot came to.
    expect(await gauge.textContent(), 'the first reading after it is only a baseline').toBe(`${before}%`);
    load(40);
    await readings(page, asked, 1);
    expect(await gauge.textContent(), 'the load now, with none of the old in it').toBe('40%');
  });
}

test('when the reading after a reboot is late the CPU gauge still moves', async ({ page }) => {
  const load = await routeCpu(page, 80);
  const asked = await open(page);
  const gauge = page.locator('#cpuValue');
  await expect(gauge).toHaveText('80%');
  load(100, [10, 0, 0, 0, 0]);
  await readings(page, asked, 1);
  expect(await gauge.textContent(), 'the first reading after it is only a baseline').toBe('80%');
  load(40);
  await lateReading(page, asked);
  expect(await gauge.textContent(), 'the late one moves it').toBe('40%');
});

test('an iowait counter that goes down is no reboot, and takes the CPU gauge no lower than 0', async ({ page }) => {
  // The kernel can lower iowait as it runs.  The first reading is 50 of 150.
  const load = await routeCpu(page, 0, [0, 0, 0, 0, 50]);
  const asked = await open(page);
  const gauge = page.locator('#cpuValue');
  await expect(gauge).toHaveText('33%');
  load(0, [0, 0, 0, 100, 0]);
  await readings(page, asked, 1);
  expect(await gauge.textContent(), 'an idle reading averaged with the last, not -20%').toBe('20%');
});

test('an iowait counter that goes down takes nothing off the load the CPU gauge shows', async ({ page }) => {
  // The first reading is 100 of 150: 50 user and 50 iowait.
  const load = await routeCpu(page, 50, [0, 0, 0, 0, 50]);
  const asked = await open(page);
  const gauge = page.locator('#cpuValue');
  await expect(gauge).toHaveText('67%');
  load(50, [50, 0, 0, 50, 0]);
  await readings(page, asked, 1);
  // 40% if the 50 that iowait lost cancel the 50 that user gained.
  expect(await gauge.textContent(), 'a 50% reading averaged with the last').toBe('60%');
});

test('a CPU reading that never comes is given up after 15 s, and the next one is made', async ({ page }) => {
  let hang = false;
  await page.route('**/system-stats.php?cpu=1', (r) => hang ? undefined : r.fallback());
  const asked = await open(page);
  hang = true;
  await page.clock.runFor(5000);
  await expect.poll(() => times(asked, CPU)).toBe(2);
  await page.clock.runFor(14_000);
  await answered(page, 1);
  expect(times(asked, CPU), 'none beside the one that is out').toBe(2);
  hang = false;
  await page.clock.runFor(1000);
  await answered(page);
  await readings(page, asked, 1);
});

test('a count that cannot be read again keeps its number', async ({ page }) => {
  // Not a regression: it holds what already worked.
  let fail = false;
  await page.route('**/api/schedule', (r) => fail ? r.fulfill({ status: 500, json: {} }) : r.fulfill({ json: [{}, {}, {}] }));
  const asked = await open(page);
  await expect(page.locator('#stat-schedules')).toHaveText('3');
  fail = true;
  await readings(page, asked, 12);
  expect(times(asked, '/api/schedule'), 'the control: it was read again').toBeGreaterThan(1);
  expect(await page.locator('#stat-schedules').textContent()).toBe('3');
});
