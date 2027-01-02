import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { putFile } from './settings-file';
import { fseqV2 } from './fseq';

// The status page's Randomised and Global Pause indicators while a playlist
// plays (parseStatus in fpp.js), against fppd.  The idle page's are in
// status-page-idle-playlist-indicators.spec.ts.

const NAME = 'fpp-tests-playing-indicators';
const SEQ = `${NAME}.fseq`;
const SEQ_PATH = `/home/fpp/media/sequences/${SEQ}`;

test.skip(!container, 'writes a sequence inside the run-web.sh container');

test('a playlist in its global pause says so, and that it is randomised every time round', async ({ page, request }) => {
  const command = (cmd: string, args: string[]) => request.post('/api/command', { data: { command: cmd, args } });
  const status = async () => (await request.get('/api/fppd/status')).json();
  const entry = { type: 'sequence', enabled: 1, playOnce: 0, sequenceName: SEQ };
  const verbose = String((await (await request.get('/api/settings/verbosePlaylistItemDetails')).json())?.value ?? '');
  try {
    // Ten seconds a sequence, so that the page is seen before the pause.
    putFile(SEQ_PATH, fseqV2({ stepMs: 50, channels: 3, frames: 200 }));
    await request.put('/api/settings/verbosePlaylistItemDetails', { data: '1' });
    const saved = await request.post(`/api/playlist/${NAME}`, { data: {
      name: NAME, version: 4, desc: '', repeat: 1, loopCount: 0, random: 2, globalPauseBetweenSequencesMS: 60_000,
      leadIn: [], mainPlaylist: [entry, entry], leadOut: [], playlistInfo: {},
    } });
    expect(saved.ok()).toBe(true);
    await command('Start Playlist', [NAME, 'true', 'false']);
    await expect.poll(async () => (await status()).current_playlist?.playlist).toBe(NAME);
    await page.goto('/index.php');
    const pause = page.locator('#globalPauseStatus');
    await expect(pause).toHaveText('Configured', { timeout: 15_000 });
    const random = page.locator('#randomizeStatus');
    await expect(random).toHaveText('Once per iteration');
    // Loading the playlist's details writes that too: blanked, it is the
    // status updates that bring it back.
    await random.evaluate((e) => { e.textContent = ''; });
    await expect(random).toHaveText('Once per iteration', { timeout: 5_000 });
    await expect(random).toBeVisible();

    await expect.poll(async () => (await status()).global_pause?.active, { timeout: 25_000 }).toBe(true);
    await expect(pause).toHaveText('Active', { timeout: 10_000 });
    await expect(pause).toBeVisible();
    await expect(pause).toHaveClass(/btn-danger/);
    await expect(pause).not.toHaveClass(/btn-info/);
  } finally {
    // Off the status page first: it asks for the playing playlist, and one
    // deleted under it answers 404, which fails the test.
    await page.goto('about:blank');
    await command('Stop Now', []);
    await request.put('/api/settings/verbosePlaylistItemDetails', { data: verbose });
    await request.delete(`/api/playlist/${NAME}`);
    inPlayer('rm', '-f', SEQ_PATH);
  }
});
