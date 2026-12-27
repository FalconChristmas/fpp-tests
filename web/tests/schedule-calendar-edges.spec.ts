import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { failApi } from './fail-api';

// The schedule calendar when it cannot be drawn, and its hover text for a
// month, where one item stands for a whole day of an entry that repeats.
// schedule-calendar-view.spec.ts has the calendar itself.

async function openCalendar(page: Page) {
  await page.goto('/scheduler.php');
  await page.locator('#schedulerPreviewActions').click();
  await page.locator('.dropdown-menu.show .dropdown-item', { hasText: 'Calendar View' }).click();
}
const said = (page: Page, text: string) => page.locator('.jGrowl-notification.alert', { hasText: text });

test('a calendar library that does not load is said, and tried again the next time', async ({ page }) => {
  const lib = (u: URL) => u.pathname.endsWith('/js/fullcalendar/index.global.min.js');
  await failApi(page, lib, 500);
  await openCalendar(page);
  await expect(said(page, 'Unable to load the calendar library.').first()).toBeVisible();
  await expect(page.locator('#scheduleCalendarModal')).toHaveCount(0);
  await page.unroute(lib);
  await page.evaluate(() => (window as any).ScheduleCalendar());
  await expect(page.locator('#scheduleCalendarModal .fc')).toBeVisible();
});

test('a span of the schedule fppd does not give is said, not shown as empty without a word', async ({ page }) => {
  await failApi(page, '/api/fppd/schedule/range', 500);
  await openCalendar(page);
  await expect(said(page, 'Unable to load the schedule for this range.').first()).toBeVisible();
  await expect(page.locator('#scheduleCalendarModal .fc')).toBeVisible();
});

test("a month's item for an entry that repeats says how often it runs that day, and between when", async ({ page }) => {
  await page.goto('/scheduler.php');
  await page.waitForFunction(() => document.readyState === 'complete');
  const info = (extra: object) => page.evaluate((extra) => {
    const d = (h: number) => new Date(2031, 0, 5, h, 0, 0).getTime() / 1000;
    const div = document.createElement('div');
    div.innerHTML = (window as any).ScheduleCalendarItemInfo({
      command: 'Volume Set', args: ['50'], startTime: d(10), endTime: d(14), enabled: true, ...extra });
    return div.innerText || div.textContent;
  }, extra);
  const month = await info({ summary: true, count: 13, repeatInterval: 1200 });
  expect(month).toMatch(/13 occurrences this day, .*10:00.* to .*2:00/);
  expect(month).toContain('Open the day or week view');
  expect(month).toContain('Every: 20 minutes');
  expect(month).not.toContain('Start:');
  const once = await info({ summary: true, count: 1 });
  expect(once).toMatch(/Start: .*10:00/);
  expect(once).not.toMatch(/occurrences|Every/);
});
