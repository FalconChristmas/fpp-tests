import { test, expect } from './fixtures';
import type { APIRequestContext, Page } from '@playwright/test';

// Randomize Playlist, in the Playlist Editor's menu: shuffles the main
// playlist's entries.  Every entry has to come out of it once and as it was,
// and Lead In and Lead Out stay where they are.

const NAME = 'fpp-tests-randomize';
const pause = (note: string, duration: number, more = {}) => ({ type: 'pause', enabled: 1, playOnce: 0, duration, note, ...more });
const MAIN = [
  pause('one', 1), pause('two', 2.5), pause('three <b>&amp;', 3, { playOnce: 1 }), pause('four', 4, { enabled: 0 }), pause('five', 5),
  { type: 'command', enabled: 1, playOnce: 0, note: 'six', command: 'Volume Set', args: ['55', ''], multisyncCommand: false, multisyncHosts: '' },
];

async function open(page: Page, request: APIRequestContext) {
  const r = await request.post(`/api/playlist/${NAME}`, {
    data: { name: NAME, version: 4, desc: '', repeat: 0, loopCount: 0, playlistInfo: {}, leadIn: [pause('in', 7)], mainPlaylist: MAIN, leadOut: [pause('out', 8)] },
  });
  expect(r.ok()).toBe(true);
  await page.goto('/playlists.php');
  await page.locator('.playlistCard h3', { hasText: new RegExp(`^${NAME}$`) }).click();
  await expect(page.locator('#playlistEditor')).toHaveClass(/hasPlaylistDetailsLoaded/);
  await expect(page.locator('#txtPlaylistName')).toHaveValue(NAME);
}

async function save(page: Page, request: APIRequestContext) {
  const saved = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/playlist/${NAME}`);
  await page.getByRole('button', { name: 'Save Playlist' }).click();
  expect((await saved).ok()).toBe(true);
  return (await request.get(`/api/playlist/${NAME}`)).json();
}

test.afterEach(async ({ request }) => {
  await request.delete(`/api/playlist/${NAME}`);
});

test('Randomize Playlist shuffles the main playlist and loses or changes no entry', async ({ page, request }) => {
  // What an untouched save writes, to compare the entries with.
  await open(page, request);
  const plain = await save(page, request);
  expect(plain.mainPlaylist.map((e: any) => e.note)).toEqual(MAIN.map((e) => e.note));

  await open(page, request);
  // Draw the last of those left each time: the order comes out reversed.
  await page.evaluate(() => { Math.random = () => 0.999999; });
  const item = page.locator('a.dropdown-item', { hasText: 'Randomize Playlist' });
  await item.evaluate((el: HTMLElement) => el.click());
  const rows = page.locator('#tblPlaylistMainPlaylist tr.playlistRow');
  await expect(rows).toHaveCount(MAIN.length);
  // Numbered for where they are now (Lead In has the first).
  const numbers = await rows.locator('.playlistRowNumber').allInnerTexts();
  expect(numbers.map((t) => parseInt(t, 10))).toEqual(MAIN.map((_, i) => i + 2));

  const shuffled = await save(page, request);
  expect(shuffled.mainPlaylist).toEqual([...plain.mainPlaylist].reverse());
  expect(shuffled.leadIn).toEqual(plain.leadIn);
  expect(shuffled.leadOut).toEqual(plain.leadOut);
});
