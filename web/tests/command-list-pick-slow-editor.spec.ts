import { test, expect } from './fixtures';
import { whenModalShown } from './dialogs';
import type { APIRequestContext, Page } from '@playwright/test';

// A command list's Add Command (an If's Then Run / Otherwise Run) opens the
// command editor over the editor it is in, loading commandEditor.php into the
// same dialog.  With that page slow to arrive (a busy player's PHP), a pick
// must still go to the list whose Add Command was clicked.
//
// Regression: 815249c39.  Until the new editor had loaded, the old one stayed
// on screen and worked, still wired to its own callback: a Set Variable picked
// for a nested If was added to the playlist entry's own list beside the If,
// and an Otherwise Run pick was lost.  The dialog now shows "Loading..." in
// place of the old editor.  Each test holds commandEditor.php back, so the
// window is there on every run (on a quick player it is a few milliseconds).

const NAME = 'fpp-tests-slow-editor';
const DELAY_MS = 2000;

let uiLevel = '0';
test.beforeEach(async ({ page, request }) => {
  await page.route(/\/commandEditor\.php/, async (route) => {
    const r = await route.fetch();
    await new Promise((done) => setTimeout(done, DELAY_MS));
    await route.fulfill({ response: r });
  });
  // If is an Advanced command.
  uiLevel = String((await (await request.get('/api/settings/uiLevel')).json()).value ?? '0');
  await request.put('/api/settings/uiLevel', { data: '1' });
  await storePlaylist(request);
});
test.afterEach(async ({ request }) => {
  await request.delete(`/api/playlist/${NAME}`);
  await request.put('/api/settings/uiLevel', { data: uiLevel || '0' });
});

async function storePlaylist(request: APIRequestContext) {
  const r = await request.post(`/api/playlist/${NAME}`, {
    data: { name: NAME, version: 4, desc: '', repeat: 0, loopCount: 0, leadIn: [], mainPlaylist: [], leadOut: [], playlistInfo: {} },
  });
  expect(r.ok(), `storing ${NAME}: ${r.status()}`).toBe(true);
}

// The playlist's New Entry dialog, set to FPP Command / If.
async function newIfEntry(page: Page) {
  await page.goto('/playlists.php');
  await page.locator('.playlistCard h3', { hasText: new RegExp(`^${NAME}$`) }).click();
  await expect(page.locator('#playlistEditor')).toHaveClass(/hasPlaylistDetailsLoaded/);
  await whenModalShown(page, () => page.locator('.playlistEntriesAddNewBtn').first().click());
  const entry = page.locator('.modal.show').filter({ has: page.locator('#pe_type') });
  await page.selectOption('#pe_type', 'command');
  await page.selectOption('#playlistEntryOptions_arg_1', 'If');
  await expect(entry.locator('#playlistEntryCommandOptions input[value="+ Add Command"]')).toHaveCount(2);
  return entry;
}

const picker = (page: Page) => page.locator('#commandEditorPopup');

// The picker, ready to pick: what a user (or a test) waits for before
// choosing a command.
async function pickerReady(page: Page) {
  await expect(picker(page).locator('#btnSaveEditorCommand')).toHaveValue('Add Command', { timeout: 15_000 });
}

async function pickSetVariable(page: Page, name: string, value: string) {
  const dialog = picker(page);
  await pickerReady(page);
  await dialog.locator('#editorCommand').selectOption('Set Variable');
  await dialog.locator('#tblCommandEditor_arg_1').fill(name);
  await dialog.locator('#tblCommandEditor_arg_3').fill(value);
  await dialog.locator('#btnSaveEditorCommand').click();
}

const summary = (name: string, value: string) => `Set Variable: ${name}, Value, ${value}, 1, 0, 100, —, false`;

test('with the editor slow to load, Then Run and Otherwise Run each get their own pick', async ({ page }) => {
  const entry = await newIfEntry(page);
  const add = entry.locator('#playlistEntryCommandOptions input[value="+ Add Command"]');

  await add.nth(0).click();
  await pickSetVariable(page, 'fppTestsThen', 'yes');
  await expect(picker(page)).toBeHidden();
  await add.nth(1).click();
  await pickSetVariable(page, 'fppTestsElse', 'no');
  await expect(picker(page)).toBeHidden();

  await expect(entry.locator('#playlistEntryCommandOptions_arg_2_container .cmdListLabel')).toHaveText([summary('fppTestsThen', 'yes')]);
  await expect(entry.locator('#playlistEntryCommandOptions_arg_4_container .cmdListLabel')).toHaveText([summary('fppTestsElse', 'no')]);
});

test('with the editor slow to load, a pick for a nested If goes into that If, not the entry\'s list', async ({ page }) => {
  const entry = await newIfEntry(page);
  await entry.locator('#playlistEntryCommandOptions input[value="+ Add Command"]').first().click();

  const dialog = picker(page);
  await pickerReady(page);
  await dialog.locator('#editorCommand').selectOption('If');
  await dialog.locator('#tblCommandEditor input[value="+ Add Command"]').first().click();
  // The control: the editor this Add Command is in is not usable while the
  // next one loads (it was, with the same "Add Command" button, so this wait
  // passed at once and the pick below went to it).
  await expect(dialog.locator('#editorCommand')).toHaveCount(0);
  await pickSetVariable(page, 'fppTestsNested', 'deep');

  await expect(dialog.locator('#editorCommand')).toHaveValue('If', { timeout: 15_000 });
  await expect(dialog.locator('.cmdListLabel')).toHaveText([summary('fppTestsNested', 'deep')]);
  await dialog.locator('#btnSaveEditorCommand').click();
  await expect(dialog).toBeHidden();
  await expect(entry.locator('#playlistEntryCommandOptions_arg_2_container .cmdListLabel')).toHaveText([/^If: .*fppTestsNested/]);
});
