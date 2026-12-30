import { test, expect } from './fixtures';
import type { APIRequestContext, Page } from '@playwright/test';

// The "-- Select Variable to Insert --" box under Set Variable's Expression
// (RenderVarInsertHelper() in fpp.js), in the Run FPP Command dialog.  It puts
// %%name%% into the expression, the form fppd replaces with the variable's
// value; a bare name would be stored as that text.  What fppd stores when the
// command is run is the end checked.

const PRESETS = 'api/configfile/commandPresets.json';
const INSTANT = 'api/configfile/instantCommand.json';
const SOURCE = 'fppTestsInsertTemp';
const RESULT = 'fppTestsInsertResult';

async function keep(request: APIRequestContext, path: string) {
  const r = await request.get(path);
  return r.ok() ? await r.text() : null;
}
async function put(request: APIRequestContext, path: string, body: unknown) {
  const r = await request.post(path, { data: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) });
  expect(r.ok(), await r.text()).toBe(true);
}
const setValue = async (request: APIRequestContext, name: string, value: string) => {
  const r = await request.post('/api/command', { data: { command: 'Set Variable', args: [name, 'Value', value, '1', '0', '100', '', 'false'] } });
  expect(r.ok()).toBe(true);
};
const variable = async (request: APIRequestContext, name: string) =>
  ((await (await request.get('/api/variables')).json()) ?? {})[name]?.value;

let saved: Record<string, string | null> = {};
test.beforeEach(async ({ request }) => {
  saved = { [PRESETS]: await keep(request, PRESETS), [INSTANT]: await keep(request, INSTANT) };
  await setValue(request, SOURCE, '21');
  await setValue(request, RESULT, 'unset');
  await put(request, INSTANT, { command: 'Set Variable', args: [RESULT, 'Expression', '', '1', '0', '100', '', 'false'] });
});
test.afterEach(async ({ request }) => {
  for (const [path, body] of Object.entries(saved)) await put(request, path, body ?? '{}');
});

async function openDialog(page: Page) {
  await page.goto('/index.php');
  const presets = page.waitForResponse((r) => r.url().includes('commandPresets.json'));
  await page.locator('button', { hasText: 'Run FPP Command' }).click();
  await presets;
  const editor = page.locator('#tblCommandEditor');
  const expr = editor.locator('.arg_expression');
  await expect(expr).toBeVisible({ timeout: 15_000 });
  const helper = editor.locator('.expressionVarHelper input');
  await expect(helper).toHaveAttribute('placeholder', '-- Select Variable to Insert --');
  return { expr, helper, arrow: editor.locator('.expressionVarHelper button.varInsertArrow') };
}
const run = (page: Page) => page.locator('#btnSaveEditorCommand').click();

test('a variable picked goes in where the cursor is, and fppd stores its value there', async ({ page, request }) => {
  const { expr, helper } = await openDialog(page);
  await expr.fill('It is  degrees');
  await expr.press('Home');
  for (let i = 0; i < 'It is '.length; i++) await expr.press('ArrowRight');
  await helper.pressSequentially(SOURCE);
  await helper.press('Tab');
  await expect(expr).toHaveValue(`It is %%${SOURCE}%% degrees`);
  await expect(helper, 'ready for the next one').toHaveValue('');
  await run(page);
  await expect.poll(() => variable(request, RESULT), { timeout: 10_000 }).toBe('It is 21 degrees');
});

test('the arrow puts the variable at the end, once, and with no name typed changes nothing', async ({ page, request }) => {
  const { expr, helper, arrow } = await openDialog(page);
  await expr.fill('Temp ');
  await expr.press('Home');
  await arrow.click();
  await expect(helper).toBeFocused();
  await expect(expr).toHaveValue('Temp ');
  await helper.pressSequentially(SOURCE);
  await arrow.click();
  await expect(expr).toHaveValue(`Temp %%${SOURCE}%%`);
  await expect(helper).toHaveValue('');
  await run(page);
  await expect.poll(() => variable(request, RESULT), { timeout: 10_000 }).toBe('Temp 21');
});

test('a variable inserted into a formula leaves a formula fppd can work out', async ({ page }) => {
  // Regression: a28dbf1b9.
  // In "=..." a variable is written as its bare name; %%name%% is for text, and
  // was what went in, leaving a formula fppd refuses.
  const { expr, helper } = await openDialog(page);
  const icon = page.locator('#tblCommandEditor .expressionValidIcon i');
  await expr.fill(`=${SOURCE}+1`);
  await expect(icon, 'the formula typed by hand').toHaveClass(/fa-check/);
  await expr.fill('=+1');
  await expr.press('Home');
  await expr.press('ArrowRight');
  await helper.pressSequentially(SOURCE);
  await helper.press('Tab');
  await expect(expr).toHaveValue(`=${SOURCE}+1`);
  await expect(icon).toHaveClass(/fa-check/);
  // The arrow button inserts at the end.
  await expr.fill('=1+');
  await helper.pressSequentially(SOURCE);
  await page.locator('#tblCommandEditor .varInsertArrow').click();
  await expect(expr).toHaveValue(`=1+${SOURCE}`);
});

test('a variable inserted into text that starts with a sum in it is still wrapped', async ({ page, request }) => {
  // "==...==" is a sum inside text, so the rest is text, not a formula.
  const { expr, helper, arrow } = await openDialog(page);
  await expr.fill('==1+1== and ');
  await helper.pressSequentially(SOURCE);
  await arrow.click();
  await expect(expr).toHaveValue(`==1+1== and %%${SOURCE}%%`);
  await run(page);
  await expect.poll(() => variable(request, RESULT), { timeout: 10_000 }).toBe('2 and 21');
});
