import { test, expect } from './fixtures';
import type { APIRequestContext, Locator, Page } from '@playwright/test';

// Scheduler ⚠ on rows fppd never runs (www/scheduler.php
// ScheduleRowDateTimeProblems): End Date before Start Date, End Date passed
// (enabled rows), same Start/End Time on a playlist.  Warn only.  Not flagged:
// a holiday/yearless end (the range repeats yearly) and End Time before Start
// Time (runs past midnight).  Seeded and restored through the API; needs a set
// clock (2020 counts as past).

const PL = 'fpp-tests-when-warn';
let before: unknown;

test.beforeEach(async ({ request }) => {
  before = await (await request.get('/api/schedule')).json();
  const r = await request.post(`/api/playlist/${PL}`, {
    data: { name: PL, version: 4, desc: '', repeat: 0, loopCount: 0, leadIn: [], mainPlaylist: [], leadOut: [], playlistInfo: {} },
  });
  expect(r.ok()).toBe(true);
});

test.afterEach(async ({ request }) => {
  expect((await request.post('/api/schedule', { data: before })).ok()).toBe(true);
  await request.post('/api/schedule/reload');
  await request.delete(`/api/playlist/${PL}`);
});

// Dates a few years ahead, so no control row ever reads as already passed.
const YEAR = new Date().getUTCFullYear() + 3;

const entry = (extra: object) => ({
  enabled: 1, day: 7 /* Everyday */, playlist: PL, sequence: 0, startTime: '19:00:00', endTime: '20:00:00',
  startTimeOffset: 0, endTimeOffset: 0, startDate: `${YEAR}-01-01`, endDate: `${YEAR}-12-31`,
  startDateOffset: 0, endDateOffset: 0, repeat: 0, stopType: 0, ...extra,
});

async function openScheduler(page: Page, request: APIRequestContext, schedule: object[]) {
  expect((await request.post('/api/schedule', { data: schedule })).ok()).toBe(true);
  await page.goto('/scheduler.php');
  await expect(page.locator('#tblScheduleBody > tr')).toHaveCount(schedule.length);
}

const row = (page: Page, i: number) => page.locator('#tblScheduleBody > tr').nth(i);
const warn = (r: Locator, field: string) => r.locator(`${field} + .schDateTimeWarning`);
const tip = (page: Page) => page.locator('.tooltip');

async function expectWarning(page: Page, r: Locator, field: string, text: string | RegExp) {
  const icon = warn(r, field);
  await expect(icon).toBeVisible();
  await expect(r.locator(field)).toHaveClass(/inputWarning/);
  await icon.hover();
  await expect(tip(page)).toContainText(text);
  await page.mouse.move(1, 1);
  await expect(tip(page)).toHaveCount(0);
}

async function expectNoWarnings(r: Locator) {
  await expect(r.locator('.schDateTimeWarning')).toHaveCount(0);
  for (const f of ['.schEndDate', '.schEndTime'])
    await expect(r.locator(f)).not.toHaveClass(/inputWarning/);
}

async function setField(field: Locator, value: string) {
  await field.fill(value);
  await field.dispatchEvent('change');
}

test('End Date before Start Date is flagged until fixed', async ({ page, request }) => {
  await openScheduler(page, request, [entry({ startDate: `${YEAR}-12-20`, endDate: `${YEAR}-12-01` }), entry({})]);
  await expectWarning(page, row(page, 0), '.schEndDate', 'End Date is before Start Date, so this will never run. Check the year.');
  // The control: an ordinary range gets nothing.
  await expectNoWarnings(row(page, 1));

  await setField(row(page, 0).locator('.schEndDate'), `${YEAR}-12-31`);
  await expectNoWarnings(row(page, 0));
});

test('holiday ranges are not flagged', async ({ page, request }) => {
  await openScheduler(page, request, [
    entry({ startDate: 'Christmas', endDate: 'NewYearsDay' }),
    entry({ startDate: `${YEAR}-11-15`, endDate: 'NewYearsDay' }),
    // fppd drops this year too, so it still repeats yearly.
    entry({ startDate: 'Thanksgiving', endDate: '2020-01-06' }),
  ]);
  for (let i = 0; i < 3; i++) await expectNoWarnings(row(page, i));
});

test('the date picker\'s Today button rechecks the row', async ({ page, request }) => {
  await openScheduler(page, request, [entry({ startDate: '2020-01-01', endDate: '2019-12-01' })]);
  const endDate = row(page, 0).locator('.schEndDate');
  await expect(warn(row(page, 0), '.schEndDate')).toBeVisible();
  // Focus opens the calendar.  FPP's own Today button (.ui-datepicker-clear),
  // not jQuery UI's, sets the date, and fires no change event.
  await endDate.focus();
  await page.locator('#ui-datepicker-div button.ui-datepicker-clear', { hasText: 'Today' }).click();
  await expect(endDate).not.toHaveValue('2019-12-01');
  // Today is the browser's date, the check uses the player's, so a runner a
  // day behind the player may see "has passed": only "before" must be gone.
  await expect(row(page, 0).locator('.schDateTimeWarning[aria-label*="before Start Date"]')).toHaveCount(0);
});

test('passed End Date is flagged only when enabled', async ({ page, request }) => {
  const past = { startDate: '2020-01-01', endDate: '2020-01-31' };
  await openScheduler(page, request, [entry(past), entry({ ...past, enabled: 0 })]);
  await expectWarning(page, row(page, 0), '.schEndDate', 'End Date has passed, so this will not run again.');
  // Last season's entry, kept disabled on purpose.
  await expectNoWarnings(row(page, 1));

  // Enabling it brings the ⚠; disabling it again takes it away.
  await row(page, 1).locator('.schEnable').check();
  await expect(warn(row(page, 1), '.schEndDate')).toBeVisible();
  await row(page, 1).locator('.schEnable').uncheck();
  await expectNoWarnings(row(page, 1));
});

test('same Start/End Time is flagged for playlists, not commands', async ({ page, request }) => {
  await openScheduler(page, request, [
    entry({ startTime: '00:00:00', endTime: '00:00:00' }),
    entry({ playlist: '', command: 'Volume Set', args: ['50'], startTime: '18:00:00', endTime: '18:00:00' }),
    // Sunset to sunset is the same moment only with the same offset.
    entry({ startTime: 'SunSet', endTime: 'SunSet', startTimeOffset: 15, endTimeOffset: 15 }),
    entry({ startTime: 'SunSet', endTime: 'SunSet', startTimeOffset: 0, endTimeOffset: 120 }),
  ]);
  await expectWarning(page, row(page, 0), '.schEndTime', /Start and End Time are the same, so this will never play\. For all day, end at (12:00(:00)? Mid|24:00(:00)?)\./);
  // Commands fire at Start Time; End Time is forced equal.
  await expectNoWarnings(row(page, 1));
  await expect(warn(row(page, 2), '.schEndTime')).toBeVisible();
  await expectNoWarnings(row(page, 3));

  // A different End Time clears it (row 1's time, in the player's format).
  await setField(row(page, 0).locator('.schEndTime'), await row(page, 1).locator('.schStartTime').inputValue());
  await expectNoWarnings(row(page, 0));
});

test('End Time before Start Time is not flagged', async ({ page, request }) => {
  await openScheduler(page, request, [
    entry({ startDate: `${YEAR}-12-24`, endDate: `${YEAR}-12-24`, startTime: '10:00:00', endTime: '09:00:00' }),
    entry({ startDate: `${YEAR}-12-31`, endDate: `${YEAR}-12-31`, startTime: '20:00:00', endTime: '00:30:00' }),
  ]);
  await expectNoWarnings(row(page, 0));
  await expectNoWarnings(row(page, 1));
});

test('a flagged entry still saves', async ({ page, request }) => {
  await openScheduler(page, request, [entry({ startDate: `${YEAR}-12-20`, endDate: `${YEAR}-12-01` })]);
  await expect(warn(row(page, 0), '.schEndDate')).toBeVisible();
  // Call SaveSchedule() directly: a late banner can push the floating
  // headings over the button.
  await expect(page.locator('#btnSaveSchedule')).toBeEnabled({ timeout: 15_000 });
  const saved = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/schedule');
  await page.evaluate(() => (window as any).SaveSchedule());
  expect((await saved).ok()).toBe(true);
  const schedule = await (await request.get('/api/schedule')).json();
  expect(schedule).toHaveLength(1);
  expect(schedule[0].endDate).toBe(`${YEAR}-12-01`);
});
