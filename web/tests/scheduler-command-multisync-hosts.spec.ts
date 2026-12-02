import { test, expect } from './fixtures';
import type { APIRequestContext, Page } from '@playwright/test';

// A Command entry on the Scheduler page (scheduler.php) can be a MultiSync
// command, sent to a list of remote hosts or to all of them.  Opening the
// page and pressing Save must keep that: SaveSchedule rebuilds every row from
// the page (GetScheduleEntryRowData), so a host list that doesn't make the
// round trip through the row's command JSON is silently dropped, and the
// command then goes to every remote instead of the ones chosen.  Each test
// puts the schedule back as it found it.

let before: unknown;

test.beforeEach(async ({ request }) => {
  before = await (await request.get('/api/schedule')).json();
});

test.afterEach(async ({ request }) => {
  await request.post('/api/schedule', { data: before });
  await request.post('/api/schedule/reload');
});

const year = new Date().getFullYear();
const HOSTS = '192.168.99.10,192.168.99.11';

function command(extra: object = {}) {
  return {
    enabled: 1, day: 7, type: 'command', playlist: '', command: 'Stop Now', args: [], startTime: '19:00:00',
    endTime: '19:00:00', startDate: `${year}-01-01`, endDate: `${year + 1}-12-31`, repeat: 0, stopType: 0, ...extra,
  };
}

async function storeSchedule(request: APIRequestContext, schedule: object[]) {
  expect((await request.post('/api/schedule', { data: schedule })).ok()).toBe(true);
}

const rows = (page: Page) => page.locator('#tblScheduleBody > tr');

async function openScheduler(page: Page) {
  await page.goto('/scheduler.php');
  await expect(page.locator('.fppTableRowTemplate .schType')).toHaveCount(1);
  // getSchedule() enables Save once the stored rows are drawn; SaveSchedule()
  // called before then posts nothing.
  await expect(page.locator('#btnSaveSchedule')).toBeEnabled({ timeout: 15_000 });
}

async function save(page: Page, request: APIRequestContext) {
  const posted = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/schedule');
  await page.evaluate(() => (window as any).SaveSchedule());
  expect((await posted).ok()).toBe(true);
  return (await request.get('/api/schedule')).json();
}

test('a scheduled MultiSync command keeps the hosts it is sent to through Save', async ({ page, request }) => {
  await storeSchedule(request, [command({ multisyncCommand: true, multisyncHosts: HOSTS })]);
  await openScheduler(page);
  await expect(rows(page)).toHaveCount(1);
  const saved = await save(page, request);
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatchObject({ command: 'Stop Now', multisyncCommand: true, multisyncHosts: HOSTS });
  // The receiving end: fppd takes the saved schedule.
  expect((await request.post('/api/schedule/reload')).ok()).toBe(true);
  expect((await request.get('/api/fppd/schedule')).ok()).toBe(true);
});

test('a MultiSync command to all hosts is saved with an empty host list', async ({ page, request }) => {
  await storeSchedule(request, [command({ multisyncCommand: true, multisyncHosts: '' })]);
  await openScheduler(page);
  const [saved] = await save(page, request);
  expect(saved).toMatchObject({ command: 'Stop Now', multisyncCommand: true, multisyncHosts: '' });
});

test('the control: a command that is not MultiSync is saved as local', async ({ page, request }) => {
  await storeSchedule(request, [command({ multisyncCommand: false })]);
  await openScheduler(page);
  const [saved] = await save(page, request);
  expect(saved).toMatchObject({ command: 'Stop Now', multisyncCommand: false });
  expect(saved).not.toHaveProperty('multisyncHosts');
});
