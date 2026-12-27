import { test, expect } from './fixtures';
import { container, inPlayer } from './container';

// "Hide sequences already in playlist" ticked with one of those sequences
// chosen: another takes its place, so the entry is not added with none.
// (playlists-page-actions.spec.ts: which the list leaves out.)

test.skip(!container, 'puts sequence files inside the run-web.sh container');

const NAME = 'fpp-tests-filtered-seq';
const SEQ = '/home/fpp/media/sequences';
const USED = 'fpp-tests-a-used.fseq', FREE = 'fpp-tests-b-free.fseq';

test('hiding the chosen sequence chooses the first one left', async ({ page, request }) => {
  inPlayer('sh', '-c', `echo x > ${SEQ}/${USED}; echo x > ${SEQ}/${FREE}`);
  try {
    expect((await request.post(`/api/playlist/${NAME}`, { data: { name: NAME, version: 4, desc: '', repeat: 0, loopCount: 0, leadIn: [],
      mainPlaylist: [{ type: 'sequence', enabled: 1, playOnce: 0, sequenceName: USED }], leadOut: [], playlistInfo: {} } })).ok()).toBe(true);
    await page.goto('/playlists.php');
    await page.locator('.playlistCard h3', { hasText: new RegExp(`^${NAME}$`) }).click();
    await expect(page.locator('#playlistEditor')).toHaveClass(/hasPlaylistDetailsLoaded/);
    await page.locator('.playlistEntriesAddNewBtn').first().click();
    await page.locator('#pe_type').selectOption('sequence');
    const list = page.locator('select.arg_sequenceName');
    await list.selectOption(USED);
    await page.locator('#filterUsedSequences').check();
    await expect(list.locator(`option[value="${USED}"]`)).toHaveCount(0);
    const first = await list.locator('option').first().getAttribute('value');
    expect(first).toBeTruthy();
    await expect(list).toHaveValue(first!);
  } finally {
    inPlayer('rm', '-f', `${SEQ}/${USED}`, `${SEQ}/${FREE}`);
    await request.delete(`/api/playlist/${NAME}`);
  }
});
