import { test, expect } from './fixtures';
import type { APIRequestContext, Page } from '@playwright/test';

// Issue #3229: a MultiSync target chosen on the Scheduler's command editor
// must survive the whole trip. "Accept Changes" only stages the edit in the
// row's hidden command JSON; the Scheduler's own Save is what writes it to
// api/schedule, and a refresh rebuilds the rows from the file. Anything that
// did not make it into that POST is gone. Each test puts the schedule back
// as it found it.

let before: unknown;

test.beforeEach(async ({ request }) => {
  before = await (await request.get('/api/schedule')).json();
});

test.afterEach(async ({ request }) => {
  await request.post('/api/schedule', { data: before });
  await request.post('/api/schedule/reload');
});

const year = new Date().getFullYear();
const HOST = '192.0.2.77';

function command(extra: object = {}) {
  return {
    enabled: 1,
    day: 7,
    type: 'command',
    playlist: '',
    command: 'Stop Now',
    args: [],
    startTime: '19:00:00',
    endTime: '19:00:00',
    startDate: `${year}-01-01`,
    endDate: `${year + 1}-12-31`,
    repeat: 0,
    stopType: 0,
    ...extra,
  };
}

const rows = (page: Page) => page.locator('#tblScheduleBody > tr');

async function storeSchedule(request: APIRequestContext, schedule: object[]) {
  expect((await request.post('/api/schedule', { data: schedule })).ok()).toBe(true);
}

async function openScheduler(page: Page) {
  await page.goto('/scheduler.php');
  await expect(rows(page)).toHaveCount(1);
}

async function openEditor(page: Page) {
  await rows(page).first().locator("input[value='Edit']").click();
  const dialog = page.locator('#commandEditorPopup');
  await expect(dialog.locator('#tblCommandEditor_multisync')).toBeVisible({ timeout: 15_000 });
  return dialog;
}

async function stagedJSON(page: Page) {
  return JSON.parse((await rows(page).first().locator('.cmdTmplJSON').textContent()) ?? '{}');
}

async function save(page: Page, request: APIRequestContext) {
  const posted = page.waitForResponse(
    (r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/schedule'
  );
  await page.evaluate(() => (window as any).SaveSchedule());
  expect((await posted).ok()).toBe(true);
  return (await request.get('/api/schedule')).json();
}

test('a MultiSync target picked in the editor survives Accept Changes, Save and a refresh', async ({ page, request }) => {
  await storeSchedule(request, [command({ multisyncCommand: false })]);
  await openScheduler(page);

  const dialog = await openEditor(page);
  await expect(dialog.locator('#tblCommandEditor_multisync')).not.toBeChecked();
  await dialog.locator('#tblCommandEditor_multisync').check();
  const custom = dialog.locator('#tblCommandEditor_multisyncHostsCustom');
  await custom.fill(HOST);
  await custom.press('Enter');
  await expect(dialog.locator("input#tblCommandEditor_multisyncHosts")).toHaveValue(HOST);

  // Accept Changes copies the editor's state into the row's hidden command
  // JSON.  Nothing has been written to the player yet.
  await dialog.locator('#btnSaveEditorCommand').click();
  await expect.poll(() => stagedJSON(page)).toMatchObject({ multisyncCommand: true, multisyncHosts: HOST });
  expect((await (await request.get('/api/schedule')).json())[0]).toMatchObject({ multisyncCommand: false });

  const saved = await save(page, request);
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatchObject({ command: 'Stop Now', multisyncCommand: true, multisyncHosts: HOST });

  // What the user sees after F5: the row is rebuilt from api/schedule, so the
  // editor must show the same target as before the refresh.
  await page.reload();
  await expect(rows(page)).toHaveCount(1);
  expect(await stagedJSON(page)).toMatchObject({ multisyncCommand: true, multisyncHosts: HOST });
  const reopened = await openEditor(page);
  await expect(reopened.locator('#tblCommandEditor_multisync')).toBeChecked();
  await expect(
    reopened.locator(`#tblCommandEditor_multisyncHostsSelect input.multisyncHostCheckbox[value='${HOST}']`)
  ).toBeChecked();
});
