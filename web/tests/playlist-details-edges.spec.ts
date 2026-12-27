import { test, expect } from './fixtures';
import type { APIRequestContext, Page } from '@playwright/test';
import { container, inPlayer } from './container';
import { failApi } from './fail-api';
import { fseqV2 } from './fseq';
import { MEDIA, putFile } from './settings-file';

// The Playlist Editor's and the status page's list of a playlist's entries,
// for entries and answers that are not the usual ones: branches and dynamic
// entries with a note, entries an older FPP or a script wrote without all of
// their fields, a sequence's length, and lists that do not load.

const NAME = 'fpp-tests-details';
const SEQ = 'fpp-tests-details-seq';

async function store(request: APIRequestContext, mainPlaylist: object[]) {
  const r = await request.post(`/api/playlist/${NAME}`, {
    data: { name: NAME, version: 4, desc: '', repeat: 0, loopCount: 0, leadIn: [], mainPlaylist, leadOut: [], playlistInfo: {} },
  });
  expect(r.ok(), `storing ${NAME}: ${r.status()}`).toBe(true);
}
async function openEditor(page: Page) {
  await page.goto('/playlists.php');
  await page.locator('.playlistCard h3', { hasText: new RegExp(`^${NAME}$`) }).click();
  await expect(page.locator('#playlistEditor')).toHaveClass(/hasPlaylistDetailsLoaded/);
}
const rows = (page: Page) => page.locator('#tblPlaylistMainPlaylist tr.playlistRow');

test.afterEach(async ({ request }) => {
  await request.delete(`/api/playlist/${NAME}`);
});

test('a branch shows its test and its note together', async ({ page, request }) => {
  await store(request, [
    { type: 'branch', enabled: 1, playOnce: 0, branchTest: 'Loop', iterationStart: 2, iterationCount: 5, trueNextBranchType: 'Index', trueNextSection: '',
      trueNextItem: 1, falseNextBranchType: 'None', falseNextSection: '', falseNextItem: 1, note: 'fpp-tests why', displayMode: 'argsAndNote' },
    { type: 'dynamic', enabled: 1, playOnce: 0, subType: 'file', dataFile: 'fpp-tests.json', drainQueue: false, note: 'fpp-tests what', displayMode: 'argsAndNote' },
  ]);
  await openEditor(page);
  await expect(rows(page).nth(0).locator('.psiDataSimple')).toContainText(/Loop: Every 5 iterations starting at 2.*Note: fpp-tests why/s);
  await expect(rows(page).nth(1).locator('.psiDataSimple')).toContainText(/fpp-tests\.json.*Note: fpp-tests what/s);
});

test('what a dynamic entry is playing is shown with it, whatever its Display Mode', async ({ page }) => {
  await page.goto('/index.php');
  await page.waitForFunction(() => document.readyState === 'complete');
  const texts = await page.evaluate(() => ['argsOnly', 'argsAndNote'].map((displayMode) => {
    const entry = { type: 'dynamic', subType: 'file', dataFile: 'fpp-tests.json', note: 'fpp-tests what', displayMode,
      dynamic: { type: 'pause', duration: 12.5 } };
    return $('<table>').html((window as any).GetPlaylistRowHTML(0, entry, 0, [])).find('.psiDataSimple').text();
  }));
  for (const t of texts) expect(t).toMatch(/fpp-tests\.json.*12\.5/s);
  expect(texts[1]).toContain('fpp-tests what');
});
declare const $: any;

test('an entry saved without some of its fields opens with zero, off or nothing for them, and is saved so', async ({ page, request }) => {
  await store(request, [
    { type: 'remap', enabled: 1, playOnce: 0, action: 'add' },
    { type: 'script', enabled: 1, playOnce: 0, scriptName: 'fpp-tests.sh' },
  ]);
  await openEditor(page);
  await expect(rows(page)).toHaveCount(2);
  const saved = page.waitForRequest((r) => r.method() === 'POST' && new URL(r.url()).pathname === `/api/playlist/${NAME}`);
  await page.evaluate(() => (window as any).markCurrentPlaylistModified());
  await page.getByRole('button', { name: 'Save Playlist' }).click();
  const main = (await saved).postDataJSON().mainPlaylist;
  expect(main[0]).toMatchObject({ type: 'remap', action: 'add', source: 0, destination: 0, count: 0, reverse: false });
  expect(main[1]).toMatchObject({ type: 'script', scriptName: 'fpp-tests.sh', scriptArgs: '', blocking: false });
});

test.describe('with a sequence on the player', () => {
  test.skip(!container, 'puts a sequence inside the run-web.sh container');
  test.beforeEach(() => putFile(`${MEDIA}/sequences/${SEQ}.fseq`, fseqV2({ stepMs: 50, channels: 4, frames: 1500 })));
  test.afterEach(() => { inPlayer('rm', '-f', `${MEDIA}/sequences/${SEQ}.fseq`); });

  test("a sequence added to a playlist gets its length from the file, and the playlist's total", async ({ page, request }) => {
    await store(request, [{ type: 'pause', enabled: 1, playOnce: 0, duration: 5 }]);
    await openEditor(page);
    await page.locator('.playlistEntriesAddNewBtn').first().click();
    await page.locator('#pe_type').selectOption('sequence');
    await page.locator('select.arg_sequenceName').selectOption(`${SEQ}.fseq`);
    await page.evaluate(() => (window as any).AddPlaylistEntry(0));
    const added = rows(page).nth(1);
    await expect(added.locator('.humanDuration')).toHaveText('Length: 01:15');
    await expect(added.locator('.psiDurationSeconds')).toHaveText('75');
    await expect(page.locator('.playlistDurationMainPlaylist').first()).toHaveText('01:20');
  });
});

test('a playlist that cannot be read is said, and nothing is opened', async ({ page, request }) => {
  await store(request, [{ type: 'pause', enabled: 1, playOnce: 0, duration: 5 }]);
  await page.goto('/playlists.php');
  const fault = await failApi(page, `/api/playlist/${NAME}`, 500);
  await page.locator('.playlistCard h3', { hasText: new RegExp(`^${NAME}$`) }).click();
  await fault.hit;
  await expect(page.locator('.modal.show', { hasText: 'Error loading playlist details!' })).toBeVisible();
  await expect(rows(page)).toHaveCount(0);
});

test('the scheduler says when the sequences cannot be listed, and keeps the one an entry plays', async ({ page, request }) => {
  const before = await (await request.get('/api/schedule')).text();
  await request.post('/api/schedule', { data: [{ enabled: 1, sequence: 1, day: 7, startTime: '10:00:00', startTimeOffset: 0, endTime: '11:00:00',
    endTimeOffset: 0, repeat: 0, startDate: '2031-01-01', endDate: '2031-12-31', stopType: 0, playlist: `${SEQ}.fseq`, command: '', args: [] }] });
  try {
    await failApi(page, '/api/sequence', 500);
    await page.goto('/scheduler.php');
    await expect(page.locator('.modal.show', { hasText: 'Error loading list of sequences' })).toBeVisible();
    await expect(page.locator('#tblScheduleBody tr .schSequence')).toHaveValue(`${SEQ}.fseq`);
  } finally {
    await request.post('/api/schedule', { data: before, headers: { 'Content-Type': 'application/json' } });
  }
});

test('with no playlist there to pick, the status page asks for none', async ({ page }) => {
  await page.goto('/index.php');
  await page.waitForFunction(() => document.readyState === 'complete' && !document.body.classList.contains('is-loading'));
  const asked: string[] = [];
  page.on('request', (r) => { if (/\/api\/playlist\//.test(r.url())) asked.push(r.url()); });
  await page.evaluate(async () => {
    $('#playlistSelect').html('<option value="">-- none --</option>');
    (window as any).PopulatePlaylistDetailsEntries(true, '');
    await fetch('api/fppd/version');
  });
  expect(asked).toEqual([]);
});
