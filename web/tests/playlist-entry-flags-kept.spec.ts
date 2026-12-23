import { test, expect } from './fixtures';
import { whenModalShown } from './dialogs';
import type { APIRequestContext, Page } from '@playwright/test';

// An entry's enabled flag has no control in the editor, but fppd skips an entry
// with it off (PlaylistEntryBase::CanPlay), and a playlist written by hand or
// through the API can set it.  The editor used to write 1 for every entry, so
// opening a playlist and saving it re-enabled a disabled one.

const NAME = 'fpp-tests-entry-flags';
const SUB = 'fpp-tests-entry-flags-sub';
const pause = (note: string, enabled: unknown) => ({ type: 'pause', enabled, playOnce: 0, duration: 5, note });

async function openEditor(page: Page, request: APIRequestContext) {
  const r = await request.post(`/api/playlist/${NAME}`, {
    data: { name: NAME, version: 4, desc: '', repeat: 0, loopCount: 0, leadIn: [], leadOut: [], playlistInfo: {},
      mainPlaylist: [pause('off', 0), pause('off, bool', false), pause('plain', 1),
        { type: 'pause', duration: 5, note: 'no flag' }, { type: 'playlist', name: SUB, enabled: 0, playOnce: 0, note: 'sub' }] },
  });
  expect(r.ok()).toBe(true);
  const sub = await request.post(`/api/playlist/${SUB}`, {
    data: { name: SUB, version: 4, desc: '', repeat: 0, loopCount: 0, leadIn: [], leadOut: [], playlistInfo: {}, mainPlaylist: [pause('in sub', 1)] },
  });
  expect(sub.ok()).toBe(true);
  await page.goto('/playlists.php');
  await page.locator('.playlistCard h3', { hasText: new RegExp(`^${NAME}$`) }).click();
  await expect(page.locator('#playlistEditor')).toHaveClass(/hasPlaylistDetailsLoaded/);
  // The class is set when the load starts; the name comes in after the rows.
  await expect(page.locator('#txtPlaylistName')).toHaveValue(NAME);
}

async function saveAndRead(page: Page, request: APIRequestContext) {
  const saved = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/playlist/${NAME}`);
  await page.getByRole('button', { name: 'Save Playlist' }).click();
  expect((await saved).ok()).toBe(true);
  const pl = await (await request.get(`/api/playlist/${NAME}`)).json();
  return pl.mainPlaylist.map((e: any) => [e.note, e.enabled]);
}

test.afterEach(async ({ request }) => {
  await request.delete(`/api/playlist/${NAME}`);
  await request.delete(`/api/playlist/${SUB}`);
});

test('opening and saving a playlist keeps each entry\'s enabled flag', async ({ page, request }) => {
  await openEditor(page, request);
  expect(await saveAndRead(page, request)).toEqual([
    ['off', 0], ['off, bool', 0], ['plain', 1], ['no flag', 1], ['sub', 0]]);
});

test('a disabled entry says so in its row, but not a sub-playlist, which plays anyway', async ({ page, request }) => {
  await openEditor(page, request);
  const headers = page.locator('#tblPlaylistMainPlaylist tr.playlistRow .psiHeader');
  await expect(headers).toHaveCount(5);
  for (const [i, off] of [true, true, false, false, false].entries()) {
    if (off) await expect(headers.nth(i)).toContainText('(disabled)');
    else await expect(headers.nth(i)).not.toContainText('(disabled)');
  }
  // The Status page draws its rows with the same function, not in edit mode.
  const status = await page.evaluate((entries) => entries.map((e) =>
    /\(disabled\)/.test((window as any).GetPlaylistRowHTML(0, e, 0))), [pause('off', 0), pause('plain', 1)]);
  expect(status).toEqual([true, false]);
});

test('a sub-playlist with the flag off, made into another type, is enabled', async ({ page, request }) => {
  // fppd played it whatever the flag said, so the entry it becomes plays too.
  await openEditor(page, request);
  const rows = page.locator('#tblPlaylistMainPlaylist tr.playlistRow');
  await whenModalShown(page, () => rows.nth(4).locator('.playlistRowEditButton').click());
  const modal = page.locator('#playlistEntryProperties');
  await page.locator('#pe_type').selectOption('pause');
  await modal.locator('input.arg_duration').fill('9');
  await modal.locator('input.arg_note').fill('was sub');
  await modal.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(modal).toBeHidden();
  expect((await saveAndRead(page, request))[4]).toEqual(['was sub', 1]);
});

test('editing a disabled entry keeps it disabled, and an entry inserted after it is enabled', async ({ page, request }) => {
  await openEditor(page, request);
  const rows = page.locator('#tblPlaylistMainPlaylist tr.playlistRow');
  await whenModalShown(page, () => rows.first().locator('.playlistRowEditButton').click());
  const modal = page.locator('#playlistEntryProperties');
  await modal.locator('input.arg_note').fill('off, edited');
  await modal.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(modal).toBeHidden();
  await expect(rows.first().locator('.psiHeader')).toContainText('(disabled)');

  // The edited row stays selected, so this goes next to the disabled one.
  await whenModalShown(page, () => page.locator('.playlistEntriesAddNewBtn').first().click());
  await page.locator('#pe_type').selectOption('pause');
  await modal.locator('input.arg_duration').fill('9');
  await modal.locator('input.arg_note').fill('new');
  await modal.getByRole('button', { name: 'Insert' }).click();
  await modal.getByText('After Selection').click();
  await expect(rows).toHaveCount(6);
  expect((await saveAndRead(page, request)).slice(0, 3)).toEqual([['off, edited', 0], ['new', 1], ['off, bool', 0]]);
});

test('saving a playlist with no name says so', async ({ page, request }) => {
  // DialogError with only one argument threw, and no dialog opened.
  await openEditor(page, request);
  for (const [field, call] of [['#txtPlaylistName', 'SavePlaylist'], ['#txtAddPlaylistName', 'AddPlaylist']]) {
    await page.evaluate(([f, c]) => {
      (document.querySelector(f) as HTMLInputElement).value = '';
      (window as any)[c]('', () => {});
    }, [field, call]);
    const dialog = page.locator('#dialogOKPopup');
    await expect(dialog).toContainText('The playlist name cannot be empty.');
    await whenShownClose(page);
    await expect(dialog).toBeHidden();
  }
});

async function whenShownClose(page: Page) {
  const dialog = page.locator('#dialogOKPopup');
  await expect(dialog).toHaveCSS('opacity', '1');
  await dialog.locator('.modal-footer button', { hasText: 'Close' }).click();
}
