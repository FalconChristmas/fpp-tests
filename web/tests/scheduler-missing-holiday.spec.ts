import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';

// A schedule entry on a holiday that is not in the list any more: fppd leaves
// it out and warns about it.  The Scheduler page keeps the name in the row,
// marked as missing, and adding the holiday again in the editor brings the
// entry back at once.
// The schedule and the holidays file are put back after.

const NAME = 'FppTestsDay';
const HOLIDAY = [{ name: 'Fpp Tests Day', shortName: NAME, month: 6, day: 20 }];
const entry = {
  enabled: 1, day: 7, type: 'command', playlist: '', command: 'Set Variable',
  args: ['fppTestsHoliday', 'Value', '1', '1', '0', '100', ''], multisyncCommand: false, multisyncHosts: '',
  startTime: '12:00:00', endTime: '12:00:00', startDate: NAME, endDate: NAME, repeat: 0, stopType: 0,
};

let schedule: unknown;
let holidays: unknown;

test.beforeEach(async ({ request }) => {
  schedule = await (await request.get('/api/schedule')).json();
  const h = await request.get('/api/configfile/user-holidays.json');
  holidays = h.ok() ? JSON.parse((await h.text()) || '[]') : [];
  expect((await request.post('/api/configfile/user-holidays.json', { data: [] })).ok()).toBe(true);
  expect((await request.post('/api/schedule', { data: [entry] })).ok()).toBe(true);
});
test.afterEach(async ({ request }) => {
  await request.post('/api/schedule', { data: schedule });
  await request.post('/api/configfile/user-holidays.json', { data: holidays });
  await request.post('/api/schedule/reload');
});

async function openScheduler(page: Page) {
  await page.goto('/scheduler.php');
  const row = page.locator('#tblScheduleBody > tr');
  await expect(row).toHaveCount(1, { timeout: 15_000 });
  return row;
}

async function addHoliday(page: Page) {
  const modal = page.locator('#holidayEditorModal');
  const shown = modal.evaluate((el) => new Promise<void>((r) => el.addEventListener('shown.bs.modal', () => r(), { once: true })));
  await page.evaluate(() => (window as any).OpenHolidayEditor());
  await shown;
  await modal.getByRole('button', { name: 'Add Holiday' }).click();
  const row = modal.locator('#tblUserHolidaysBody tr').last();
  await row.locator('.holName').fill(HOLIDAY[0].name);
  await row.locator('.holName').blur(); // makes the config name from it
  await expect(row.locator('.holShortName')).toHaveValue(NAME);
  await row.locator('.holMonth').selectOption(String(HOLIDAY[0].month));
  await row.locator('.holDay').selectOption(String(HOLIDAY[0].day));
  const reloaded = page.waitForEvent('load');
  await modal.getByRole('button', { name: 'Save', exact: true }).click();
  await reloaded;
}

test('adding the holiday again brings the entry back and takes the warning down', async ({ page, request }) => {
  // Regression: fpp f6fc0d35d0 (FalconChristmas/fpp#3329).  Only the page was
  // loaded again: fppd kept the old schedule, and the warning, until midnight.
  const warnings = async () => ((await (await request.get('/api/fppd/warnings')).json()) as string[])
    .filter((w) => w.includes(NAME));
  await request.post('/api/schedule/reload');
  await expect.poll(warnings, { timeout: 15_000 }).toHaveLength(1);

  await openScheduler(page);
  await addHoliday(page);
  expect(await (await request.get('/api/configfile/user-holidays.json')).json()).toEqual(HOLIDAY);
  await expect.poll(warnings, { message: 'warnings that name the holiday', timeout: 10_000 }).toEqual([]);
});

test('a notice says so when fppd does not confirm the reload', async ({ page }) => {
  // Regression: fpp f6fc0d35d0 (FalconChristmas/fpp#3329).
  await openScheduler(page);
  await page.route((u) => u.pathname === '/api/schedule/reload', (route) => route.fulfill({ status: 503, body: '{}' }));
  await addHoliday(page);
  await expect(page.locator('.jGrowl-notification', { hasText: 'Schedule not reloaded' })).toContainText('503', { timeout: 5000 });
});

test('the row keeps the name of a missing holiday, warns, and can be moved to a date', async ({ page }) => {
  // Regression: fpp f779a5f029 (FalconChristmas/fpp#3329).  The list showed
  // "Specify Date" as if it were chosen, so picking that did nothing.
  const row = await openScheduler(page);
  const start = row.locator('select.holStartDate');
  await expect(start).toHaveValue(NAME);
  await expect(start.locator('option:checked')).toHaveText(`${NAME} (missing)`);
  await expect(row.locator('.schDateTimeWarning')).toHaveCount(2);

  await start.selectOption('SpecifyDate');
  await expect(start).toBeHidden();
  await expect(row.locator('input.schStartDate')).toBeVisible();
  await expect(row.locator('input.schStartDate')).toHaveValue(/^\d{4}-\d{2}-\d{2}$/);
  await expect(row.locator('.schDateTimeWarning')).toHaveCount(1);
});

test('a missing holiday whose name starts with a digit is marked too', async ({ page, request }) => {
  // Regression: fpp ad6fbcd32d (FalconChristmas/fpp#3329).  The page took
  // 4thofFppTests, made from "4th of Fpp Tests", for a date.
  const name = '4thofFppTests';
  expect((await request.post('/api/schedule', { data: [{ ...entry, startDate: name, endDate: name }] })).ok()).toBe(true);
  const row = await openScheduler(page);
  await expect(row.locator('select.holStartDate option:checked')).toHaveText(`${name} (missing)`);
  await expect(row.locator('.schDateTimeWarning')).toHaveCount(2);
});

test('a holiday in the list, and a date, are not marked', async ({ page, request }) => {
  expect((await request.post('/api/configfile/user-holidays.json', { data: HOLIDAY })).ok()).toBe(true);
  expect((await request.post('/api/schedule', { data: [{ ...entry, endDate: `${new Date().getFullYear() + 1}-12-31` }] })).ok()).toBe(true);
  const row = await openScheduler(page);
  await expect(row.locator('select.holStartDate option:checked')).toHaveText(HOLIDAY[0].name);
  await expect(row.locator('option[data-missing]')).toHaveCount(0);
  await expect(row.locator('.schDateTimeWarning')).toHaveCount(0);
});
