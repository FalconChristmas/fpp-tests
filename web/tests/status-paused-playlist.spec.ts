import { test, expect } from './fixtures';
import type { APIRequestContext, Page } from '@playwright/test';
import { container, inPlayer } from './container';
import { putFile } from './settings-file';
import { fseqV2 } from './fseq';

// A playlist paused while the status page is open: paused from elsewhere (a
// button, a command preset, a remote), the page has to say so and keep its
// time still, and its buttons still have to act on the paused show.  The
// entries are sequences of three channels at 50 ms a frame, two minutes long,
// so nothing is shown and the entry can't end during the test; a pause entry
// can't be paused (PlaylistEntryBase::Pause() does nothing).

const NAME = 'fpp-tests-paused';
const SEQ = 'fpp-tests-paused.fseq';
const SEQ_PATH = `/home/fpp/media/sequences/${SEQ}`;
const seqEntry = { type: 'sequence', enabled: 1, playOnce: 0, sequenceName: SEQ };

test.skip(!container, 'writes a sequence inside the run-web.sh container');

test.beforeAll(() => {
  putFile(SEQ_PATH, fseqV2({ stepMs: 50, channels: 3, frames: 2400 }));
});
test.afterAll(() => {
  inPlayer('rm', '-f', SEQ_PATH);
});

async function store(request: APIRequestContext, main: object[], leadOut: object[] = []) {
  const r = await request.post(`/api/playlist/${NAME}`, { data: { name: NAME, version: 4, desc: '', repeat: 0, loopCount: 0,
    leadIn: [], mainPlaylist: main, leadOut, playlistInfo: {} } });
  expect(r.ok()).toBe(true);
}
test.afterEach(async ({ request }) => {
  await request.post('/api/playlists/stop');
  await request.get('/api/sequence/current/stop');
  await request.delete(`/api/playlist/${NAME}`);
});

const status = async (request: APIRequestContext) => (await (await request.get('/api/fppd/status')).json());
// "<status_name> <entry>" for this playlist, or "idle".
const state = async (request: APIRequestContext) => {
  const s = await status(request);
  return s.current_playlist?.playlist === NAME ? `${s.status_name} ${s.current_playlist.index}` : s.status_name;
};

// Pick the playlist on the page and press Play; wait for fppd.
async function play(page: Page, request: APIRequestContext) {
  await page.goto('/index.php');
  await expect(page.locator(`#playlistSelect option[value="${NAME}"]`)).toHaveCount(1, { timeout: 15_000 });
  await page.selectOption('#playlistSelect', NAME);
  await page.locator('#btnPlay').click();
  await expect.poll(() => state(request), { timeout: 15_000 }).toBe('playing 1');
}

async function pause(request: APIRequestContext) {
  expect((await request.post('/api/playlists/pause')).ok()).toBe(true);
  await expect.poll(() => state(request), { timeout: 10_000 }).toMatch(/^paused /);
}

const playerStatus = (page: Page) => page.locator('#txtPlayerStatus');
const timePlayed = (page: Page) => page.locator('#txtTimePlayed');

test('a playlist paused in fppd shows as Paused with its time held, and Playing again once resumed', async ({ page, request }) => {
  // fppd pushes status over the socket about once a second; the held clock
  // is checked across fresh pushes rather than after a fixed sleep.
  let pushes = 0;
  page.on('websocket', (ws) => ws.on('framereceived', () => pushes++));
  await store(request, [seqEntry]);
  await play(page, request);
  await expect(playerStatus(page)).toHaveText(new RegExp(`^Playing .*'${SEQ}'`), { timeout: 10_000 });

  await pause(request);
  // The page follows fppd: Paused, the same entry, and Stop still offered.
  await expect(playerStatus(page)).toHaveText(new RegExp(`^Paused .*'${SEQ}'`), { timeout: 10_000 });
  await expect(page.locator('#playlistRow1')).toHaveClass(/PlaylistRowPlaying/);
  await expect(page.locator('#btnStopNow')).toBeEnabled();
  // Its clock is fppd's, and it stands still while paused.
  const held = (await status(request)).time_elapsed;
  await expect(timePlayed(page)).toHaveText(held, { timeout: 10_000 });
  const seen = pushes;
  await expect.poll(() => pushes, { timeout: 10_000 }).toBeGreaterThanOrEqual(seen + 3);
  await expect(timePlayed(page)).toHaveText(held);
  expect((await status(request)).time_elapsed, 'the control: fppd held its time too').toBe(held);

  expect((await request.post('/api/playlists/resume')).ok()).toBe(true);
  await expect.poll(() => state(request), { timeout: 10_000 }).toBe('playing 1');
  await expect(playerStatus(page)).toHaveText(new RegExp(`^Playing .*'${SEQ}'`), { timeout: 10_000 });
  await expect(timePlayed(page)).not.toHaveText(held, { timeout: 10_000 });
});

test('Stop Now on a paused playlist stops it, and the page goes back to Idle', async ({ page, request }) => {
  await store(request, [seqEntry], [{ type: 'pause', enabled: 1, playOnce: 0, duration: 300 }]);
  await play(page, request);
  await pause(request);
  await expect(playerStatus(page)).toHaveText(/^Paused /, { timeout: 10_000 });

  await page.locator('#btnStopNow').click();
  // At once, lead-out and all.
  await expect.poll(() => state(request), { timeout: 5_000 }).toBe('idle');
  await expect(playerStatus(page)).toHaveText('Idle', { timeout: 10_000 });
  await expect(page.locator('#btnPlay')).toBeEnabled();
  await expect(page.locator('#btnStopNow')).toBeDisabled();
});

test('Stop Gracefully on a paused playlist plays the paused entry on, and the page says it is stopping', async ({ page, request }) => {
  // The entry is two minutes long, so the stop is watched only as far as
  // fppd taking the paused entry up again (it is not left paused for ever,
  // which would never finish the stop) and the page saying so.
  await store(request, [seqEntry, { type: 'pause', enabled: 1, playOnce: 0, duration: 300 }], [{ type: 'pause', enabled: 1, playOnce: 0, duration: 2 }]);
  await play(page, request);
  await pause(request);
  const held = (await status(request)).time_elapsed;

  await page.locator('#btnStopGracefully').click();
  // Not left paused forever: the entry plays on, and the page says it is stopping.
  await expect.poll(() => state(request), { timeout: 5_000 }).toBe('stopping gracefully 1');
  await expect.poll(async () => (await status(request)).time_elapsed, { timeout: 5_000 }).not.toBe(held);
  await expect(playerStatus(page)).toHaveText(/^Playing .* - Stopping Gracefully$/, { timeout: 10_000 });
});

test('Next pressed on a paused playlist moves fppd on, or the page says it did not', async ({ page, request }) => {
  // FAULT (FUTURE.md "Next / Previous do nothing while a playlist is paused"):
  // Playlist::NextItem() and PrevItem() return unless the status is
  // PLAYING, while the Next Playlist Item command still answers "Next Item
  // Playing".  The status page keeps Next and Previous enabled while paused,
  // so the press is dropped and nothing says so.
  test.fail();
  await store(request, [seqEntry, seqEntry]);
  await play(page, request);
  await pause(request);
  await page.locator('#btnNext').click();
  const told = page.locator('#jGrowl .jGrowl-notification').filter({ hasText: /unable|paused|not/i });
  await expect.poll(async () => (await state(request)) !== 'paused 1' || (await told.count()) > 0, { timeout: 5_000 }).toBe(true);
});

test('a sequence paused outside a playlist shows as Paused', async ({ page, request }) => {
  // FAULT (FUTURE.md "A sequence paused outside a playlist is reported as
  // playing"): fppd answers OK to togglePause for a sequence started on its
  // own, but api/fppd/status still says status 1, "playing".  And
  // parseStatus()'s branch for such a sequence assigns the name over its
  // "Playing "/"Paused " prefix, so the page couldn't say Paused either way.
  test.fail();
  expect((await request.get(`/api/sequence/${SEQ}/start/0`)).ok()).toBe(true);
  await expect.poll(async () => (await status(request)).current_sequence, { timeout: 10_000 }).toBe(SEQ);
  await page.goto('/index.php');
  await expect(playerStatus(page)).toContainText(SEQ, { timeout: 15_000 });
  expect((await request.post('/api/sequence/current/togglePause')).ok()).toBe(true);
  await expect.poll(async () => (await status(request)).status_name, { timeout: 5_000 }).toBe('paused');
  await expect(playerStatus(page)).toHaveText(/^Paused /, { timeout: 10_000 });
});
