import { test, expect } from './fixtures';
import type { APIRequestContext, Page } from '@playwright/test';

// What a Branch entry's row says it does (psiDetailsForEntryBranch(),
// psiDetailsForEntrySimpleBranch() and psiDetailsBranchDestination() in
// fpp.js): the test, and where the playlist goes when it is true and when it
// is false.  It is all a user has to check a show's jumps by without opening
// each entry, and the row is also what Save Playlist reads the entry from.

const NAME = 'fpp-tests-branch-rows';
const CALLED = 'fpp-tests-branch-called';

const branch = (fields: Record<string, unknown>) => ({ type: 'branch', enabled: 1, playOnce: 0, ...fields });

const TIME = branch({
  branchTest: 'Time', startTime: '22:00:00', endTime: '02:00:00',
  trueNextBranchType: 'Index', trueNextSection: 'leadOut', trueNextItem: 1,
  falseNextBranchType: 'Offset', falseNextItem: -2,
});
const LOOP = branch({
  branchTest: 'Loop', loopTest: 'iteration', iterationStart: 3, iterationCount: 5,
  trueNextBranchType: 'Playlist', trueBranchPlaylist: CALLED,
  // No section: the one this entry is in.
  falseNextBranchType: 'Index', falseNextSection: '', falseNextItem: 4,
});
const MQTT = branch({
  branchTest: 'MQTT', mqttTopic: 'fpp-tests/door', mqttMessage: 'open',
  trueNextBranchType: 'Offset', trueNextItem: 2,
  falseNextBranchType: 'Playlist', falseBranchPlaylist: CALLED,
});
const NOTHING = branch({
  branchTest: 'Time', startTime: '06:00:00', endTime: '07:00:00',
  trueNextBranchType: 'None', falseNextBranchType: 'Index', falseNextSection: 'mainPlaylist', falseNextItem: 1,
});
const ENTRIES = [TIME, LOOP, MQTT, NOTHING];

const store = async (request: APIRequestContext, name: string, mainPlaylist: object[]) => {
  const r = await request.post(`/api/playlist/${name}`, {
    data: { name, version: 4, desc: '', repeat: 0, loopCount: 0, leadIn: [], mainPlaylist,
            leadOut: [{ type: 'pause', enabled: 1, playOnce: 0, duration: 1 }], playlistInfo: {} },
  });
  expect(r.ok(), `storing ${name}: ${r.status()}`).toBe(true);
};

let verbose = '';
test.beforeEach(async ({ request }) => {
  verbose = String((await (await request.get('/api/settings/verbosePlaylistItemDetails')).json())?.value ?? '');
  await store(request, CALLED, [{ type: 'pause', enabled: 1, playOnce: 0, duration: 1 }]);
  await store(request, NAME, ENTRIES);
});
test.afterEach(async ({ request }) => {
  await request.put('/api/settings/verbosePlaylistItemDetails', { data: verbose });
  for (const name of [NAME, CALLED]) await request.delete(`/api/playlist/${name}`);
});

async function openEditor(page: Page) {
  await page.goto('/playlists.php');
  await page.locator('.playlistCard h3', { hasText: new RegExp(`^${NAME}$`) }).click();
  await expect(page.locator('#playlistEditor')).toHaveClass(/hasPlaylistDetailsLoaded/);
  await expect(page.locator('#txtPlaylistName')).toHaveValue(NAME);
  const rows = page.locator('#tblPlaylistMainPlaylist tr.playlistRow');
  await expect(rows).toHaveCount(ENTRIES.length);
  return rows;
}

test('a Branch row with verbose details gives the test and both destinations', async ({ page, request }) => {
  await request.put('/api/settings/verbosePlaylistItemDetails', { data: '1' });
  const rows = await openEditor(page);
  const said = (i: number) => rows.nth(i).locator('.psiData .field_test');
  await expect(said(0)).toBeVisible();
  await expect(said(0)).toHaveText('22:00:00 < X < 02:00:00, True: Index: leadOut/1, False: Offset: -2');
  await expect(said(1)).toHaveText(`Every 5 iterations starting at 3, True: Call Playlist: "${CALLED}", False: Index: 4`);
  // The message's closing quote is left out today; either way is fine.
  await expect(said(2)).toHaveText(new RegExp(`^MQTT: Topic: "fpp-tests/door", Message: "open"?, True: Offset: 2, False: Call Playlist: "${CALLED}"$`));
  // Do Nothing is not a destination: only the other way is given.
  await expect(said(3)).toHaveText('06:00:00 < X < 07:00:00, False: Index: mainPlaylist/1');
});

test('a Branch row without verbose details says the same, with the kind of test', async ({ page, request }) => {
  await request.put('/api/settings/verbosePlaylistItemDetails', { data: '0' });
  const rows = await openEditor(page);
  const said = (i: number) => rows.nth(i).locator('.psiDataSimple');
  await expect(said(0)).toBeVisible();
  await expect(said(0)).toHaveText('Time: 22:00:00 < X < 02:00:00, True: Index: leadOut/1, False: Offset: -2');
  await expect(said(1)).toHaveText(`Loop: Every 5 iterations starting at 3, True: Call Playlist: "${CALLED}", False: Index: 4`);
  await expect(said(3)).toHaveText('Time: 06:00:00 < X < 07:00:00, False: Index: mainPlaylist/1');
});

test('Save Playlist keeps every kind of Branch as it was', async ({ page, request }) => {
  await openEditor(page);
  const saved = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/playlist/${NAME}`);
  await page.getByRole('button', { name: 'Save Playlist' }).click();
  expect((await saved).ok()).toBe(true);
  const { mainPlaylist } = await (await request.get(`/api/playlist/${NAME}`)).json();
  expect(mainPlaylist).toHaveLength(ENTRIES.length);
  ENTRIES.forEach((e, i) => expect(mainPlaylist[i], `entry ${i + 1}`).toMatchObject(e));
});
