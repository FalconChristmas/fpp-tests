import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { modalSettled } from './dialogs';

// Picking another command in a Command Presets row opens the command editor
// for it; Cancel Edit must leave the preset the one it was
// (EditCommandTemplateCanceled() in fpp.js puts the row's command back).
// Otherwise the row shows a command that Save does not write.

const FILE = 'api/configfile/commandPresets.json';
let before: string | null = null;
test.beforeEach(async ({ request }) => {
  const r = await request.get(FILE);
  before = r.ok() ? await r.text() : null;
});
test.afterEach(async ({ request }) => {
  await request.post(FILE, { data: Buffer.from(before ?? '{"commands":[]}') });
});

const stored = async (request: APIRequestContext) => ((await (await request.get(FILE)).json()).commands ?? []) as any[];

test('Cancel Edit after picking another command leaves the preset showing, and saved as, the one it was', async ({ page, request }) => {
  const commands = [
    { name: 'fpp-tests loud', command: 'Volume Set', args: ['70'], multisyncCommand: false, multisyncHosts: '', presetSlot: 0 },
    { name: 'fpp-tests other', command: 'Volume Set', args: ['20'], multisyncCommand: false, multisyncHosts: '', presetSlot: 0 },
  ];
  expect((await request.post(FILE, { data: Buffer.from(JSON.stringify({ commands })) })).ok()).toBe(true);
  await page.goto('/commandPresets.php');
  const rows = page.locator('#tblCommandsBody > tr');
  await expect(rows).toHaveCount(2, { timeout: 15_000 });
  const command = rows.nth(0).locator('.cmdTmplCommand');
  await expect(command).toHaveValue('Volume Set');

  await command.selectOption('Volume Increase');
  const editor = page.locator('#commandEditorPopup');
  await expect(editor.locator('#editorCommand')).toHaveValue('Volume Increase', { timeout: 15_000 });
  await modalSettled(page, 'commandEditorPopup');
  await editor.locator('#btnCancelCommandEditor').click();
  await expect(editor).toBeHidden();
  await expect(command).toHaveValue('Volume Set');

  // The other row is changed, so there is something to save.
  await rows.nth(1).locator('.cmdTmplName').fill('fpp-tests renamed');
  const posted = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('commandPresets.json'));
  await page.locator('button[value="Save"]:visible').first().click();
  expect((await posted).ok()).toBe(true);
  const after = await stored(request);
  expect(after.map((c) => [c.name, c.command, c.args])).toEqual([
    ['fpp-tests loud', 'Volume Set', ['70']], ['fpp-tests renamed', 'Volume Set', ['20']],
  ]);
});
