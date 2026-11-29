import { test, expect } from './fixtures';
import type { APIRequestContext, Page } from '@playwright/test';
import { container } from './container';
import { MEDIA, putFile, readFile } from './settings-file';

// The Scheduler page builds what Save writes from its table, and the table is
// empty until api/schedule has answered.  Save used to be live from the start
// and getSchedule()'s .fail() was empty, so a Save while the schedule was
// still loading, or after its load failed, wrote [] over schedule.json: the
// show's whole schedule gone, with "Schedule saved" on the screen.  A damaged
// schedule.json (api/schedule answers 200 null) or a row the page throws on
// did the same, or saved only the rows drawn before it.
// Regression: 3249896f3.

const PL = 'fpp-tests-save-before-load';
const FILE = `${MEDIA}/config/schedule.json`;
let before: unknown;

const year = new Date().getFullYear();
const entry = (startTime: string) => ({
  enabled: 1, day: 7, type: 'playlist', playlist: PL, startTime, endTime: '23:00:00',
  startDate: `${year}-01-01`, endDate: `${year + 1}-12-31`, repeat: 0, stopType: 0,
});
const SCHEDULE = [entry('17:00:00'), entry('18:00:00'), entry('19:00:00')];

test.beforeEach(async ({ request }) => {
  before = await (await request.get('/api/schedule')).json();
  expect((await request.post(`/api/playlist/${PL}`, {
    data: { name: PL, version: 4, desc: '', repeat: 0, loopCount: 0, leadIn: [], mainPlaylist: [], leadOut: [], playlistInfo: {} },
  })).ok()).toBe(true);
  expect((await request.post('/api/schedule', { data: SCHEDULE })).ok()).toBe(true);
});
test.afterEach(async ({ request }) => {
  await request.post('/api/schedule', { data: Array.isArray(before) ? before : [] });
  await request.post('/api/schedule/reload');
  await request.delete(`/api/playlist/${PL}`);
});

// Every POST of the schedule the page makes.
function posts(page: Page) {
  const seen: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/schedule') seen.push(r.postData() ?? '');
  });
  return seen;
}

// A click on Save as a user would make it, enabled or not: a disabled button
// takes the click and does nothing.
// SaveSchedule() starts its POST inside the click handler, so a request the
// page makes after the click goes out after any POST the click made.
async function save(page: Page) {
  await page.locator('input[value="Save"]:visible').first().click({ force: true });
  await page.evaluate(async () => { await fetch('api/fppd/version'); });
}

const startTimes = async (request: APIRequestContext) =>
  (await (await request.get('/api/schedule')).json()).map((e: any) => e.startTime);

test('a Save after the schedule failed to load does not write an empty schedule over it', async ({ page, request }) => {
  const sent = posts(page);
  await page.route('**/api/schedule', (route) =>
    route.request().method() === 'GET' ? route.fulfill({ status: 500, body: 'no' }) : route.fallback());
  const loaded = page.waitForResponse((r) => r.request().method() === 'GET' && new URL(r.url()).pathname === '/api/schedule');
  await page.goto('/scheduler.php');
  await loaded;
  await save(page);
  expect(sent).toEqual([]);
  expect(await startTimes(request)).toEqual(['17:00:00', '18:00:00', '19:00:00']);
  // And the page says why Save does nothing.
  await expect(page.locator('.modal.show', { hasText: 'Schedule Not Loaded' })).toBeVisible();
  await expect(page.locator('input[value="Save"]:visible').first()).toBeDisabled();
});

test('a Save while the schedule is still loading does not write an empty schedule over it', async ({ page, request }) => {
  const sent = posts(page);
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  await page.route('**/api/schedule', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    await held;
    await route.fallback();
  });
  await page.goto('/scheduler.php');
  await expect(page.locator('input[value="Save"]:visible').first()).toBeVisible();
  await save(page);
  expect(sent).toEqual([]);
  expect(await startTimes(request)).toEqual(['17:00:00', '18:00:00', '19:00:00']);

  // Once the schedule is on the page, Save is back and saves it.
  release();
  await expect(page.locator('#tblScheduleBody > tr')).toHaveCount(3, { timeout: 15_000 });
  const saveButton = page.locator('input[value="Save"]:visible').first();
  await expect(saveButton).toBeEnabled();
  const posted = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/schedule');
  await saveButton.click();
  expect((await posted).ok()).toBe(true);
  expect(await startTimes(request)).toEqual(['17:00:00', '18:00:00', '19:00:00']);
});

test('a Save with an unreadable schedule.json on the player leaves the file as it was', async ({ page }) => {
  test.skip(!container, 'writes schedule.json inside the run-web.sh container');
  // api/schedule answers 200 "null" for a file that is not JSON.
  const broken = JSON.stringify(SCHEDULE).slice(0, -20);
  putFile(FILE, broken);
  const sent = posts(page);
  const loaded = page.waitForResponse((r) => r.request().method() === 'GET' && new URL(r.url()).pathname === '/api/schedule');
  await page.goto('/scheduler.php');
  await loaded;
  await save(page);
  expect(sent).toEqual([]);
  expect(readFile(FILE)).toBe(broken);
  // Reloading can't mend the file: the page says what will.
  const dialog = page.locator('.modal.show', { hasText: 'Schedule Not Loaded' });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('File Manager');
});

test('a schedule entry the page cannot show leaves Save off, not saving the rows before it', async ({ page }) => {
  test.skip(!container, 'writes schedule.json inside the run-web.sh container');
  // The page draws the rows one by one; one it throws on stopped the load
  // part way, and Save then wrote only the rows drawn so far.
  const odd = JSON.stringify([SCHEDULE[0], null, SCHEDULE[2]], null, 4);
  putFile(FILE, odd);
  const sent = posts(page);
  const loaded = page.waitForResponse((r) => r.request().method() === 'GET' && new URL(r.url()).pathname === '/api/schedule');
  await page.goto('/scheduler.php');
  await loaded;
  await save(page);
  expect(sent).toEqual([]);
  expect(readFile(FILE)).toBe(odd);
  await expect(page.locator('.modal.show', { hasText: 'Schedule Not Loaded' })).toBeVisible();
  await expect(page.locator('input[value="Save"]:visible').first()).toBeDisabled();
});
