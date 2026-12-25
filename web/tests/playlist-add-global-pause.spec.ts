import { test, expect } from './fixtures';
import { whenModalShown } from './dialogs';

// The Global Pause Between Sequences of the Add a New Playlist dialog
// (playlists.php, updateAddGlobalPauseIndicator() in fpp.js): the dialog
// marks it as on, and the new playlist is saved with it.

const NAME = 'fpp-tests-add-paused';

test.afterEach(async ({ page, request }) => {
  await page.goto('about:blank');
  await request.delete(`/api/playlist/${NAME}`);
});

test('a new playlist given a global pause says it is on, and is saved with it', async ({ page, request }) => {
  await page.goto('/playlists.php');
  await whenModalShown(page, () => page.locator('.playlistAddNewBtn').first().click());
  const pause = page.locator('#globalPauseAddPlaylist');
  const on = page.locator('#globalPauseAddIndicator');
  await expect(on).toBeHidden();
  await page.locator('#txtAddPlaylistName').fill(NAME);
  await pause.fill('1500');
  await pause.press('Tab');
  await expect(on).toBeVisible();
  await expect(on).toHaveText('Global pause enabled');
  await pause.fill('0');
  await pause.press('Tab');
  await expect(on).toBeHidden();
  await pause.fill('2500');
  await pause.press('Tab');

  const saved = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/playlist/${NAME}`);
  await page.locator('.modal.show').getByRole('button', { name: 'Add Playlist' }).click();
  expect((await saved).ok()).toBe(true);
  await expect(page.locator('#txtPlaylistName')).toHaveValue(NAME);
  expect((await (await request.get(`/api/playlist/${NAME}`)).json()).globalPauseBetweenSequencesMS).toBe(2500);
});
