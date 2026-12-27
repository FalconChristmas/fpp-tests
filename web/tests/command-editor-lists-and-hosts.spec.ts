import { test, expect } from './fixtures';
import type { APIRequestContext, Page } from '@playwright/test';

// The command editor's list of commands (an If's Then Run) and list of
// MultiSync hosts, with what a hand edit or an older FPP can leave in them.

const INSTANT = '/api/configfile/instantCommand.json';
let before: string | null = null;
test.beforeEach(async ({ request }) => {
  const r = await request.get(INSTANT);
  before = r.ok() ? await r.text() : null;
});
test.afterEach(async ({ request }) => { await request.post(INSTANT, { data: Buffer.from(before ?? '{}') }); });

async function open(page: Page, request: APIRequestContext, command: object) {
  expect((await request.post(INSTANT, { data: Buffer.from(JSON.stringify(command)) })).ok()).toBe(true);
  await page.goto('/index.php');
  const presets = page.waitForResponse((r) => r.url().includes('commandPresets.json'));
  await page.locator('button', { hasText: 'Run FPP Command' }).click();
  await presets;
  const dialog = page.locator('#commandEditorPopup');
  await expect(dialog.locator('#editorCommand')).toHaveValue((command as any).command);
  return dialog;
}
const data = (page: Page) => page.evaluate(() => {
  const json: any = {};
  (window as any).CommandToJSON('editorCommand', 'tblCommandEditor', json);
  return json;
});

test('Then Run set to run its commands together is saved so', async ({ page, request }) => {
  const stop = { command: 'Stop Now', args: [] };
  const dialog = await open(page, request, { command: 'If', args: ['', JSON.stringify([stop, { command: 'Volume Set', args: ['50', ''] }]), 'Sequential', '[]', 'Sequential'] });
  const labels = dialog.locator('.cmdListLabel');
  // An argument left empty is shown as a dash, not as nothing.
  await expect(labels).toHaveText(['Stop Now', 'Volume Set: 50, —']);
  await dialog.locator('.toggleStyleGroup:visible label', { hasText: 'Parallel' }).click();
  expect((await data(page)).args[2]).toBe('Parallel');
  expect((await data(page)).args[4]).toBe('Sequential');
});

test('a command list that is damaged opens empty, and one with a nameless command shows it as none', async ({ page, request }) => {
  const dialog = await open(page, request, { command: 'If', args: ['', '[{"command": ', 'Sequential', '[{}]', 'Sequential'] });
  await expect(dialog.locator('.cmdListLabel')).toHaveText(['(none)']);
  await expect(dialog.locator('text=No commands — click Add Command to configure.')).toHaveCount(1);
});

test('a host typed into the MultiSync hosts is added and sent to; a listed one is ticked, not added again', async ({ page, request }) => {
  await page.route((u) => u.pathname === '/api/remotes', (r) => r.fulfill({ json: { '192.0.2.5': '192.0.2.5 - fpp-tests-five' } }));
  const dialog = await open(page, request, { command: 'Stop Now', args: [], multisyncCommand: true, multisyncHosts: '192.0.2.9, 192.0.2.5' });
  const boxes = dialog.locator('input.multisyncHostCheckbox');
  const ticked = () => boxes.evaluateAll((b) => b.filter((x) => (x as HTMLInputElement).checked).map((x) => (x as HTMLInputElement).value));
  // Saved hosts are ticked, and one no longer found is kept.
  expect(await ticked()).toEqual(['192.0.2.5', '192.0.2.9']);

  const box = dialog.locator('[id$=_multisyncHostsCustom]');
  const add = dialog.locator('[id$=_multisyncHosts_row] input[value="Add"]');
  await add.click();
  await box.fill('  ');
  await add.click();
  await expect(boxes).toHaveCount(2);
  await boxes.first().uncheck();
  await box.fill('192.0.2.5');
  await add.click();
  await expect(boxes).toHaveCount(2);
  await box.fill(' fpp-tests-attic.local ');
  await box.press('Enter');
  await expect(boxes).toHaveCount(3);
  await expect(box).toHaveValue('');
  const json = await data(page);
  expect(json.multisyncCommand).toBe(true);
  expect(json.multisyncHosts).toBe('192.0.2.5,192.0.2.9,fpp-tests-attic.local');
});
