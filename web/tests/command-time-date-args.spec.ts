import { test, expect } from './fixtures';
import type { APIRequestContext, Page } from '@playwright/test';

// The time and date arguments of a command (PrintArgInputs() in fpp.js).
// None of FPP's own commands has one, but a plugin's may, and the editor is
// the only place its user sets them: what is typed has to be what is sent.
// The command is added to fppd's list by the test, and the run is caught on
// its way to fppd, which has no such command.

const PRESETS = 'api/configfile/commandPresets.json';
const INSTANT = 'api/configfile/instantCommand.json';
const COMMAND = 'fpp-tests Plugin Alarm';
// Within the years the date picker offers, whenever this runs.
const YEAR = new Date().getFullYear() + 1;

async function keep(request: APIRequestContext, path: string) {
  const r = await request.get(path);
  return r.ok() ? await r.text() : null;
}
async function put(request: APIRequestContext, path: string, body: unknown) {
  const r = await request.post(path, { data: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) });
  expect(r.ok(), await r.text()).toBe(true);
}

let saved: Record<string, string | null> = {};
test.beforeEach(async ({ request }) => {
  saved = { [PRESETS]: await keep(request, PRESETS), [INSTANT]: await keep(request, INSTANT) };
});
test.afterEach(async ({ request }) => {
  for (const [path, body] of Object.entries(saved)) await put(request, path, body ?? '{}');
});

async function withPluginCommand(page: Page) {
  const real = await (await page.request.get('/api/commands')).json();
  const alarm = { name: COMMAND, category: 'fpp-tests', args: [
    { name: 'at', type: 'time', description: 'At', optional: false },
    { name: 'on', type: 'date', description: 'On', optional: false },
    { name: 'text', type: 'string', description: 'Text', optional: false },
  ] };
  await page.route((u) => u.pathname === '/api/commands', (route) => route.fulfill({ json: [...real, alarm] }));
  const sent: any[] = [];
  await page.route((u) => u.pathname === '/api/command', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    sent.push(route.request().postDataJSON());
    await route.fulfill({ status: 200, contentType: 'text/plain', body: 'OK' });
  });
  return sent;
}

async function openDialog(page: Page, url = '/index.php') {
  await page.goto(url);
  await page.locator('button', { hasText: 'Run FPP Command' }).click();
  await expect(page.locator('#commandEditorPopup #editorCommand')).toHaveValue(COMMAND, { timeout: 15_000 });
  const arg = (name: string) => page.locator(`#tblCommandEditor .arg_${name}`);
  await expect(arg('text')).toBeVisible();
  return arg;
}

test("a plugin command's time and date are sent as typed, in their places", async ({ page, request }) => {
  const sent = await withPluginCommand(page);
  await put(request, INSTANT, { command: COMMAND, args: [] });
  const arg = await openDialog(page);
  await arg('at').fill('18:45:30');
  await arg('at').press('Tab');
  await arg('on').fill(`${YEAR}-12-24`);
  await arg('on').press('Tab');
  await arg('text').fill('wake up');
  await expect(arg('at')).toHaveValue('18:45:30');
  await expect(arg('on')).toHaveValue(`${YEAR}-12-24`);
  await page.locator('#btnSaveEditorCommand').click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toMatchObject({ command: COMMAND, args: ['18:45:30', `${YEAR}-12-24`, 'wake up'] });
});

test('a time and date saved with the command are shown again, and sent unchanged', async ({ page, request }) => {
  const sent = await withPluginCommand(page);
  await put(request, INSTANT, { command: COMMAND, args: ['06:05:04', `${YEAR}-02-28`, 'again'] });
  const arg = await openDialog(page);
  await expect(arg('at')).toHaveValue('06:05:04');
  await expect(arg('on')).toHaveValue(`${YEAR}-02-28`);
  await page.locator('#btnSaveEditorCommand').click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toMatchObject({ command: COMMAND, args: ['06:05:04', `${YEAR}-02-28`, 'again'] });
});

// The dialog is on every page, but only some include the time picker: on the
// others it stopped at the time argument and showed no saved values.
for (const url of ['/index.php', '/gpio.php', '/scheduler.php', '/playlists.php', '/settings.php']) {
  test(`a time argument has its picker and its saved value on ${url}`, async ({ page, request }) => {
    // Regression: ec35e98f7.  Only some pages include the picker, and on the others the editor stopped
    // with a script error.
    await withPluginCommand(page);
    await put(request, INSTANT, { command: COMMAND, args: ['06:05:04', `${YEAR}-02-28`, 'again'] });
    const arg = await openDialog(page, url);
    await expect(arg('at')).toHaveClass(/ui-timepicker-input/);
    await expect(arg('at')).toHaveValue('06:05:04');
    await arg('at').click();
    await page.locator('.ui-timepicker-wrapper:visible li', { hasText: '07:30:00' }).first().click();
    await expect(arg('at')).toHaveValue('07:30:00');
    await expect(arg('text')).toHaveValue('again');
  });
}
