import { test, expect } from './fixtures';

// The playlist editor's "Playlist Actions" menu (Rename, Copy, Delete, ...) is
// usable once a playlist is open, even when the editor's own setup -- run from
// an idle callback -- comes after the playlist was opened from its card, as it
// does when the browser is busy.
//
// Regression: 5549ad471 ("fix(playlist): Playlist Actions stays enabled over a
// playlist opened early"). The setup ended by disabling the menu, so it stayed
// disabled over the open playlist; the nightly's Rename Playlist test timed out
// on it now and then.

const NAME = 'fpp-tests-actions';
const pause = (duration: number) => ({ type: 'pause', enabled: 1, playOnce: 0, duration });

test.afterEach(async ({ request }) => { await request.delete(`/api/playlist/${NAME}`); });

test('a playlist opened from its card before the editor has set itself up has its Playlist Actions menu', async ({ page, request }) => {
  const r = await request.post(`/api/playlist/${NAME}`, {
    data: { name: NAME, version: 4, desc: '', repeat: 0, loopCount: 0, leadIn: [], mainPlaylist: [pause(2)], leadOut: [] },
  });
  expect(r.ok()).toBe(true);
  // Hold the page's idle callbacks until the playlist is open, as a busy
  // browser does.
  await page.addInitScript(() => {
    const held: Array<() => void> = [];
    (window as any).requestIdleCallback = (cb: IdleRequestCallback) => {
      held.push(() => cb({ didTimeout: false, timeRemaining: () => 50 }));
      return held.length;
    };
    (window as any).fppTestsRunIdle = () => held.splice(0).forEach((f) => f());
  });
  await page.goto('/playlists.php');
  await page.locator('.playlistCard h3', { hasText: new RegExp(`^${NAME}$`) }).click();
  await expect(page.locator('#playlistEditor')).toHaveClass(/hasPlaylistDetailsLoaded/);
  await expect(page.locator('#txtPlaylistName')).toHaveValue(NAME);
  await page.evaluate(() => (window as any).fppTestsRunIdle());
  // The editor's setup makes the entry lists sortable: once they are, it has run.
  await expect(page.locator('#tblPlaylistMainPlaylist')).toHaveClass(/ui-sortable/);
  await expect(page.locator('#playlistEditMoreButton')).toBeEnabled();
  await page.locator('#playlistEditMoreButton').click();
  await expect(page.locator('.playlistEditMoreButtonMenu a', { hasText: 'Rename Playlist' })).toBeVisible();
});
