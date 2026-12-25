import { test, expect } from './fixtures';
import type { APIRequestContext, Page } from '@playwright/test';

// Text a playlist entry holds that looks like a number: a script's arguments
// ("007"), the body of a POST ("1.0"), the MQTT message a Branch waits for.
// GetPlaylistEntry() in fpp.js reads each entry back out of its row on Save
// Playlist, touched or not, so opening a playlist to change one thing must
// leave the text of every other entry as it was.

const NAME = 'fpp-tests-number-text';

const script = (scriptArgs: string) =>
  ({ type: 'script', enabled: 1, playOnce: 0, scriptName: 'fpp-tests-none.sh', scriptArgs, blocking: false });
const post = (data: string) =>
  ({ type: 'url', enabled: 1, playOnce: 0, method: 'POST', url: 'http://fpp-tests.invalid/', data });
const branch = (mqttMessage: string) =>
  ({ type: 'branch', enabled: 1, playOnce: 0, branchTest: 'MQTT', mqttTopic: 'fpp-tests/door', mqttMessage,
     trueNextBranchType: 'Offset', trueNextItem: 1, falseNextBranchType: 'None' });

async function store(request: APIRequestContext, mainPlaylist: object[]) {
  const r = await request.post(`/api/playlist/${NAME}`, {
    data: { name: NAME, version: 4, desc: '', repeat: 0, loopCount: 0, leadIn: [], mainPlaylist, leadOut: [], playlistInfo: {} },
  });
  expect(r.ok(), `storing ${NAME}: ${r.status()}`).toBe(true);
}

const texts = async (request: APIRequestContext) => {
  const [s, u, b] = (await (await request.get(`/api/playlist/${NAME}`)).json()).mainPlaylist;
  return [s.scriptArgs, u.data, b.mqttMessage];
};

async function openAndSave(page: Page) {
  await page.goto('/playlists.php');
  await page.locator('.playlistCard h3', { hasText: new RegExp(`^${NAME}$`) }).click();
  await expect(page.locator('#playlistEditor')).toHaveClass(/hasPlaylistDetailsLoaded/);
  await expect(page.locator('#txtPlaylistName')).toHaveValue(NAME);
  await expect(page.locator('#tblPlaylistMainPlaylist tr.playlistRow')).toHaveCount(3);
  const saved = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/playlist/${NAME}`);
  await page.getByRole('button', { name: 'Save Playlist' }).click();
  expect((await saved).ok()).toBe(true);
}

test.afterEach(async ({ request }) => {
  await request.delete(`/api/playlist/${NAME}`);
});

test('text with letters in it is saved as it was', async ({ page, request }) => {
  // The control for the test below: the same entries, opened and saved the
  // same way, with text no one could take for a number.
  const want = ['007 red', '1.0;', 'open 01'];
  await store(request, [script(want[0]), post(want[1]), branch(want[2])]);
  expect(await texts(request)).toEqual(want);
  await openAndSave(page);
  expect(await texts(request)).toEqual(want);
});

test('text that looks like a number is saved as it was', async ({ page, request }) => {
  const want = ['007', '1.0', '0x10'];
  await store(request, [script(want[0]), post(want[1]), branch(want[2])]);
  expect(await texts(request), 'as stored, before the editor').toEqual(want);
  await openAndSave(page);
  // Compared as text: a plain 5 saved as the number 5 is the same argument.
  const after = (await texts(request)).map(String);
  test.fail(true, 'saving turns 007 into 7, 1.0 into 1 and 0x10 into 16 (FPP bug: GetPlaylistEntry)');
  expect(after).toEqual(want);
});
