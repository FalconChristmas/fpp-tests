import { test, expect } from './fixtures';
import { whenModalShown } from './dialogs';
import type { APIRequestContext, Page } from '@playwright/test';
import { container, inPlayer } from './container';

// A playlist entry's checkbox args (a Script's Blocking, a Remap's Reverse, a
// Dynamic entry's Drain Queue) through the entry modal: AddPlaylistEntry()
// in fpp.js reads the box into the row, EditPlaylistEntry() sets the box from
// the row.  Get either wrong and a save quietly flips the flag, e.g. a
// blocking script turns into one the playlist no longer waits for.

const NAME = 'fpp-tests-entry-bools';
const SCRIPT = 'fpp-tests-bool.sh';

const script = (blocking: boolean, note: string) =>
  ({ type: 'script', enabled: 1, playOnce: 0, scriptName: SCRIPT, scriptArgs: '', blocking, note });

async function storePlaylist(request: APIRequestContext, sections: { leadIn?: object[]; mainPlaylist?: object[]; leadOut?: object[] }) {
  const r = await request.post(`/api/playlist/${NAME}`, {
    data: { name: NAME, version: 4, desc: '', repeat: 0, loopCount: 0, leadIn: [], mainPlaylist: [], leadOut: [], playlistInfo: {}, ...sections },
  });
  expect(r.ok(), `storing ${NAME}: ${r.status()}`).toBe(true);
}

async function storedPlaylist(request: APIRequestContext) {
  return (await request.get(`/api/playlist/${NAME}`)).json();
}

async function openEditor(page: Page) {
  await page.goto('/playlists.php');
  await page.locator('.playlistCard h3', { hasText: new RegExp(`^${NAME}$`) }).click();
  await expect(page.locator('#playlistEditor')).toHaveClass(/hasPlaylistDetailsLoaded/);
  // The class is set before the playlist has loaded; Save needs its name.
  await expect(page.locator('#txtPlaylistName')).toHaveValue(NAME);
}

async function savePlaylist(page: Page) {
  const saved = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/playlist/${NAME}`);
  await page.getByRole('button', { name: 'Save Playlist' }).click();
  expect((await saved).ok()).toBe(true);
}

// Opens the Edit Entry modal on a row, and waits for it to finish showing.
async function editRow(page: Page, row: ReturnType<Page['locator']>) {
  await whenModalShown(page, () => row.locator('.playlistRowEditButton').click());
  const modal = page.locator('.modal.show');
  await expect(modal.locator('.modal-title')).toHaveText('Edit Entry');
  return modal;
}

const rowsOf = (page: Page, table: string) => page.locator(`#${table} tr.playlistRow`);

test.beforeAll(() => {
  if (container) inPlayer('sh', '-c', `printf '#!/bin/sh\\n' > /home/fpp/media/scripts/${SCRIPT}`);
});
test.afterAll(() => {
  if (container) inPlayer('rm', '-f', `/home/fpp/media/scripts/${SCRIPT}`);
});
test.afterEach(async ({ request }) => {
  await request.delete(`/api/playlist/${NAME}`);
});

test('New Entry saves a ticked Blocking as true and an unticked one as false', async ({ page, request }) => {
  test.skip(!container, "puts a script in the run-web.sh container's media");
  await storePlaylist(request, {});
  await openEditor(page);
  const rows = rowsOf(page, 'tblPlaylistMainPlaylist');
  for (const [blocking, note] of [[true, 'waits'], [false, 'runs on']] as const) {
    await whenModalShown(page, () => page.locator('.playlistEntriesAddNewBtn').first().click());
    const modal = page.locator('.modal.show');
    await page.locator('#pe_type').selectOption('script');
    await modal.locator('select.arg_scriptName').selectOption(SCRIPT);
    await modal.locator('input.arg_blocking').setChecked(blocking);
    await modal.locator('input.arg_note').fill(note);
    const before = await rows.count();
    await modal.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(rows).toHaveCount(before + 1);
    await expect(modal).toBeHidden();
  }
  await savePlaylist(page);
  const pl = await storedPlaylist(request);
  expect(pl.mainPlaylist).toEqual([
    expect.objectContaining({ type: 'script', scriptName: SCRIPT, blocking: true, note: 'waits' }),
    expect.objectContaining({ type: 'script', scriptName: SCRIPT, blocking: false, note: 'runs on' }),
  ]);
  // fppd reads the playlist as saved: the first script blocks, the second doesn't.
  const all = await (await request.get('/api/playlists/validate')).json();
  expect(all.find((p: { name: string }) => p.name === NAME)?.valid).toBe(true);
});

test("Edit Entry shows each entry's own Blocking, and Save keeps it, in its own section and place", async ({ page, request }) => {
  // Edit sets the box from the row (ticked or not) and Save writes the box
  // back over the same row, so a box set wrongly flips the flag on save.
  await storePlaylist(request, {
    leadIn: [script(true, 'in')],
    mainPlaylist: [script(false, 'main 1'), script(true, 'main 2'), script(false, 'main 3')],
    leadOut: [script(false, 'out')],
  });
  await openEditor(page);
  const main = rowsOf(page, 'tblPlaylistMainPlaylist');
  const leadIn = rowsOf(page, 'tblPlaylistLeadIn');
  const leadOut = rowsOf(page, 'tblPlaylistLeadOut');

  const edits = [
    { row: leadIn.nth(0), blocking: true, note: 'in, edited' },
    { row: main.nth(0), blocking: false, note: 'main 1, edited' },
    { row: main.nth(1), blocking: true, note: 'main 2, edited' },
    { row: leadOut.nth(0), blocking: false, note: 'out, edited' },
  ];
  for (const { row, blocking, note } of edits) {
    const modal = await editRow(page, row);
    const box = modal.locator('input.arg_blocking');
    if (blocking) await expect(box).toBeChecked();
    else await expect(box).not.toBeChecked();
    await modal.locator('input.arg_note').fill(note);
    await modal.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(modal).toBeHidden();
  }
  // Edited in place: no section gained or lost a row.
  await expect(leadIn).toHaveCount(1);
  await expect(main).toHaveCount(3);
  await expect(leadOut).toHaveCount(1);

  await savePlaylist(page);
  const pl = await storedPlaylist(request);
  const pick = (es: any[]) => es.map((e) => [e.note, e.blocking]);
  expect(pick(pl.leadIn)).toEqual([['in, edited', true]]);
  expect(pick(pl.mainPlaylist)).toEqual([['main 1, edited', false], ['main 2, edited', true], ['main 3', false]]);
  expect(pick(pl.leadOut)).toEqual([['out, edited', false]]);
});

test('Save As New on a Lead Out entry puts the copy right after it, with its flag', async ({ page, request }) => {
  await storePlaylist(request, {
    mainPlaylist: [script(false, 'main')],
    leadOut: [script(true, 'out 1'), script(false, 'out 2')],
  });
  await openEditor(page);
  const leadOut = rowsOf(page, 'tblPlaylistLeadOut');
  const modal = await editRow(page, leadOut.nth(0));
  await expect(modal.locator('input.arg_blocking')).toBeChecked();
  await modal.locator('input.arg_note').fill('out 1, copy');
  await modal.getByRole('button', { name: 'Save As New', exact: true }).click();
  await expect(modal).toBeHidden();
  await expect(leadOut).toHaveCount(3);
  await expect(rowsOf(page, 'tblPlaylistMainPlaylist')).toHaveCount(1);

  await savePlaylist(page);
  const pl = await storedPlaylist(request);
  expect(pl.mainPlaylist.map((e: any) => [e.note, e.blocking])).toEqual([['main', false]]);
  expect(pl.leadOut.map((e: any) => [e.note, e.blocking])).toEqual([['out 1', true], ['out 1, copy', true], ['out 2', false]]);
});

test('Remap Reverse and Dynamic Drain Queue survive an edit both ways', async ({ page, request }) => {
  // The other two checkbox args, which fppd reads as numbers: a remap
  // copies its channels backwards, a plugin's dynamic entry plays every item it gets.
  await storePlaylist(request, {
    mainPlaylist: [
      { type: 'remap', enabled: 1, playOnce: 0, action: 'add', source: 1, destination: 101, count: 10, loops: 1, reverse: true, note: 'r1' },
      { type: 'remap', enabled: 1, playOnce: 0, action: 'add', source: 1, destination: 201, count: 10, loops: 1, reverse: false, note: 'r2' },
      { type: 'dynamic', enabled: 1, playOnce: 0, subType: 'plugin', pluginName: 'fpp-tests-plugin', pluginHost: '127.0.0.1', drainQueue: true, note: 'd1' },
      { type: 'dynamic', enabled: 1, playOnce: 0, subType: 'plugin', pluginName: 'fpp-tests-plugin', pluginHost: '127.0.0.1', drainQueue: false, note: 'd2' },
    ],
  });
  await openEditor(page);
  const main = rowsOf(page, 'tblPlaylistMainPlaylist');
  const boxes = ['reverse', 'reverse', 'drainQueue', 'drainQueue'];
  const want = [true, false, true, false];
  for (let i = 0; i < 4; i++) {
    const modal = await editRow(page, main.nth(i));
    const box = modal.locator(`input.arg_${boxes[i]}`);
    if (want[i]) await expect(box).toBeChecked();
    else await expect(box).not.toBeChecked();
    await modal.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(modal).toBeHidden();
  }
  await savePlaylist(page);
  const pl = await storedPlaylist(request);
  expect(pl.mainPlaylist.map((e: any, i: number) => [e.note, e[boxes[i]]]))
    .toEqual([['r1', true], ['r2', false], ['d1', true], ['d2', false]]);
});

test('Insert with no entry selected says so and changes nothing', async ({ page, request }) => {
  // AddPlaylistEntry(2/3) puts the entry next to the selected one; with none
  // selected it must say so, not drop the entry without a word.
  await storePlaylist(request, { mainPlaylist: [{ type: 'pause', enabled: 1, playOnce: 0, duration: 5 }] });
  await openEditor(page);
  const rows = rowsOf(page, 'tblPlaylistMainPlaylist');
  await expect(rows).toHaveCount(1);
  await expect(page.locator('#tblPlaylistDetails .playlistSelectedEntry')).toHaveCount(0);
  for (const where of ['Before Selection', 'After Selection']) {
    await whenModalShown(page, () => page.locator('.playlistEntriesAddNewBtn').first().click());
    const modal = page.locator('#playlistEntryProperties');
    await page.locator('#pe_type').selectOption('pause');
    await modal.locator('input.arg_duration').fill('9');
    await modal.getByRole('button', { name: 'Insert' }).click();
    await modal.getByText(where).click();
    const ok = page.locator('#dialogOKPopup');
    await expect(ok).toContainText('No playlist item selected');
    await ok.locator('.modal-footer button', { hasText: 'Close' }).click();
    await expect(ok).toBeHidden();
    await expect(rows).toHaveCount(1);
  }
  // Nothing changed, so nothing to save: the stored playlist is as it was.
  expect((await storedPlaylist(request)).mainPlaylist.map((e: any) => e.duration)).toEqual([5]);
  await expect(rows.first()).toContainText('5');
});

test('a script stored with blocking: 1 still blocks after the editor saves it', async ({ page, request }) => {
  // FUTURE.md "Playlist editor: a checkbox arg stored as 1 saves as false".
  // fppd reads blocking with asBool() (drainQueue and reverse with asInt()),
  // so 1 blocks, and the API stores it so.  The editor tests a row's field
  // against the text 'true' (GetPlaylistEntry, EditPlaylistEntry), so opening
  // the playlist and saving it, without touching the entry, writes false.
  // The tests above, with true, are the control.
  test.fail();
  await storePlaylist(request, { mainPlaylist: [{ ...script(true, 'one'), blocking: 1 }] });
  await openEditor(page);
  await savePlaylist(page);
  expect((await storedPlaylist(request)).mainPlaylist[0].blocking).toBeTruthy();
});
