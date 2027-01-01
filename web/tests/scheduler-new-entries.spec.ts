import { test, expect } from './fixtures';
import type { APIRequestContext, Page } from '@playwright/test';

// What a new Scheduler entry starts as, on a player and on a remote, and the
// date picker's Holidays button.

let before: unknown;
test.beforeEach(async ({ request }) => { before = await (await request.get('/api/schedule')).json(); });
test.afterEach(async ({ request }) => {
  await request.post('/api/schedule', { data: before });
  await request.put('/api/settings/fppMode', { data: 'player', headers: { 'Content-Type': 'text/plain' } });
});

async function open(page: Page, request: APIRequestContext) {
  await request.post('/api/schedule', { data: [] });
  await page.goto('/scheduler.php');
  await page.waitForFunction(() => (window as any).scheduleLoaded === true);
  await page.locator('[onclick="AddScheduleEntry();"]:visible').first().click();
  const row = page.locator('#tblScheduleBody > tr');
  await expect(row).toHaveCount(1);
  return row;
}

test('a new entry starts today, in the first days of a month as well', async ({ page, request }) => {
  await page.clock.setFixedTime(new Date(2031, 2, 5, 12, 0, 0));
  const row = await open(page, request);
  await expect(row.locator('.schStartDate')).toHaveValue('2031-03-05');
  await expect(row.locator('.schEndDate')).toHaveValue(/^\d{4}-12-31$/);
  await expect(row.locator('.schType')).toHaveValue('playlist');
});

test('on a remote a new entry is a command, and one made a playlist is flagged as it is saved', async ({ page, request }) => {
  // A remote's fppd plays what its player sends; it does not start playlists.
  await request.put('/api/settings/fppMode', { data: 'remote', headers: { 'Content-Type': 'text/plain' } });
  const row = await open(page, request);
  await expect(row.locator('.schType')).toHaveValue('command');
  const warning = page.locator('#remoteEntryTypeWarning');
  await expect(warning).toBeHidden();

  await page.route((u) => u.pathname === '/api/schedule', (r) => (
    r.request().method() === 'POST' ? r.fulfill({ json: { status: 'OK' } }) : r.fallback()));
  await page.evaluate(() => {
    const $ = (window as any).$;
    const row = $('#tblScheduleBody > tr');
    row.find('.schType').val('playlist').trigger('change');
    row.find('.schPlaylist').append('<option>fpp-tests-list</option>').val('fpp-tests-list');
    row.find('.schEnable').prop('checked', true);
    (window as any).SaveSchedule();
  });
  await expect(warning).toBeVisible();
  await expect(row).toHaveClass(/inputWarning/);
});

test("the date picker's Holidays button puts a holiday in place of the date, and it is saved by name", async ({ page, request }) => {
  const row = await open(page, request);
  const start = row.locator('.schStartDate');
  await start.click();
  await page.locator('.ui-datepicker-buttonpane button', { hasText: 'Holidays' }).click();
  await expect(start).toBeHidden();
  const holidays = row.locator('select.holidays.holStartDate');
  await expect(holidays).toBeVisible();
  await expect(holidays).toHaveValue('Christmas');
  await expect(row.locator('.schStartDateOffset')).toBeVisible();
  const data = await page.evaluate(() => (window as any).GetScheduleEntryRowData((window as any).$('#tblScheduleBody > tr')));
  expect(data.startDate).toBe('Christmas');

  // A holiday's own name in the field is kept when it changes; anything else is not a date.
  await page.evaluate(() => { const $ = (window as any).$; (window as any).DateChanged($('.schStartDate:last')); });
  await expect(start).toHaveValue('Christmas');
  await page.evaluate(() => { const $ = (window as any).$; (window as any).DateChanged($('.schStartDate:last').val('Fpptestsmas')); });
  await expect(start).toHaveValue(/^\d{4}-12-31$/);
});

const entry = (n: number) => ({ enabled: 1, sequence: 0, playlist: '', day: 7, startTime: '17:00:00', startTimeOffset: 0,
  endTime: '18:00:00', endTimeOffset: 0, repeat: 0, startDate: '2030-01-01', endDate: `20${31 + n}-12-31`, stopType: 0,
  command: 'Volume Set', args: ['70'], multisyncCommand: false, multisyncHosts: '' });

test('Add under a long schedule shows the new entry, with the focus in it', async ({ page, request }) => {
  // Regression: f368aa8ce8 (#3467).  The new entry was added far below the window
  // and nothing on the page moved, so Add looked as if it did nothing.
  await page.setViewportSize({ width: 1366, height: 768 });
  await request.post('/api/schedule', { data: Array.from({ length: 20 }, (_, i) => entry(i)) });
  await page.goto('/scheduler.php');
  await page.waitForFunction(() => (window as any).scheduleLoaded === true);
  const rows = page.locator('#tblScheduleBody > tr');
  await expect(rows).toHaveCount(20);
  await expect(rows.last()).not.toBeInViewport();
  // Loading the page does not take it to the last entry.
  expect(await page.evaluate(() => window.scrollY)).toBe(0);

  await page.locator('[onclick="AddScheduleEntry();"]:visible').first().click();
  await expect(rows).toHaveCount(21);
  await expect(rows.last()).toBeInViewport({ ratio: 1 });
  await expect(rows.last().locator('.schEnable')).toBeFocused();
});

test('the first visit with a schedule keeps the seconds setting without a message', async ({ page, request }) => {
  // Regression: 9e120ec918 (#3467).  "ScheduleSeconds setting saved." came up on a
  // page where nothing had been changed.
  await request.post('/api/schedule', { data: [entry(0)] });
  // As on a player that has never had the setting.
  await page.addInitScript(() => document.addEventListener('DOMContentLoaded', () => {
    delete (window as any).settings.ScheduleSeconds;
  }));
  await page.goto('/scheduler.php');
  // The page has the setting once its save is answered, right before any message.
  await page.waitForFunction(() => (window as any).settings.ScheduleSeconds === 0);
  // So a message made now comes after it.
  await page.evaluate(() => (window as any).$.jGrowl('fpp-tests last'));
  await expect(page.locator('.jGrowl-notification', { hasText: 'fpp-tests last' })).toBeVisible();
  // Looked at once: a message goes away by itself.
  expect((await page.locator('.jGrowl-notification').allInnerTexts()).filter((t) => t.includes('ScheduleSeconds'))).toEqual([]);
});
