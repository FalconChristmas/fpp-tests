import { test, expect } from './fixtures';
import type { APIRequestContext, Page } from '@playwright/test';
import { container, inPlayer } from './container';
import { putFile } from './settings-file';

// The rows of the status page's playlist details for entries the editor does
// not write (GetPlaylistRowHTML() and psiExtraMediaBadge() in fpp.js): what a
// Dynamic entry has fetched and is playing, a hand-written list of extra
// media, and entries of a playlist older than today's entry types.

const NAME = 'fpp-tests-entry-details';
const OTHER = 'fpp-tests-entry-plain';
const DYNAMIC = '/home/fpp/media/fpp-tests-dynamic.json';

const pause = (duration: number) => ({ type: 'pause', enabled: 1, playOnce: 0, duration });
async function store(request: APIRequestContext, name: string, mainPlaylist: object[]) {
  const r = await request.post(`/api/playlist/${name}`, {
    data: { name, version: 4, desc: '', repeat: 0, loopCount: 0, leadIn: [], mainPlaylist, leadOut: [], playlistInfo: {} },
  });
  expect(r.ok(), `storing ${name}: ${r.status()}`).toBe(true);
}
const command = (request: APIRequestContext, cmd: string, args: string[]) =>
  request.post('/api/command', { data: { command: cmd, args } });

let verbose = '';
test.beforeEach(async ({ request }) => {
  verbose = String((await (await request.get('/api/settings/verbosePlaylistItemDetails')).json())?.value ?? '');
  await command(request, 'Stop Now', []);
});
test.afterEach(async ({ page, request }) => {
  // The idle status page re-reads the picked playlist; closed before it goes.
  await page.goto('about:blank');
  await command(request, 'Stop Now', []);
  await request.put('/api/settings/verbosePlaylistItemDetails', { data: verbose });
  for (const name of [NAME, OTHER]) await request.delete(`/api/playlist/${name}`);
});

const rows = (page: Page) => page.locator('#tblPlaylistMainPlaylist tr.playlistRow');
async function pick(page: Page, name: string) {
  await expect(page.locator('#playlistSelect option', { hasText: name })).toHaveCount(1, { timeout: 15_000 });
  const loaded = page.waitForResponse((r) => new URL(r.url()).pathname === `/api/playlist/${name}`);
  await page.locator('#playlistSelect').selectOption(name);
  expect((await loaded).ok()).toBe(true);
}

for (const [mode, setting, box] of [['simple', '0', '.psiDataSimple'], ['verbose', '1', '.psiData']] as const) {
  test(`a Dynamic entry's row shows what it is playing now, with ${mode} details`, async ({ page, request }) => {
    test.skip(!container, "puts the entry's file in the run-web.sh container");
    putFile(DYNAMIC, JSON.stringify({ mainPlaylist: [pause(77)] }));
    try {
      await request.put('/api/settings/verbosePlaylistItemDetails', { data: setting });
      await store(request, NAME, [{ type: 'dynamic', enabled: 1, playOnce: 0, subType: 'file', dataFile: DYNAMIC, drainQueue: 0 }]);
      expect((await command(request, 'Start Playlist', [NAME, 'false', 'false'])).ok()).toBe(true);
      await expect.poll(async () => (await (await request.get('/api/fppd/playlist/config')).json()).mainPlaylist?.[0]?.dynamic?.duration,
        { timeout: 10_000 }).toBe(77);
      await page.goto('/index.php');
      await expect(rows(page)).toHaveCount(1, { timeout: 15_000 });
      const said = rows(page).locator(box);
      await expect(said).toBeVisible();
      await expect(said).toContainText(DYNAMIC);
      await expect(said).toContainText('77 seconds');
    } finally {
      inPlayer('rm', '-f', DYNAMIC);
    }
  });
}

test('each file of a hand-written extraMedia list is named with its slot', async ({ page, request }) => {
  await request.put('/api/settings/verbosePlaylistItemDetails', { data: '0' });
  await store(request, NAME, [{ type: 'media', enabled: 1, playOnce: 0, mediaName: 'fpp-tests-main.mp3',
    extraMedia: [{ mediaName: 'fpp-tests-a.mp4' }, { mediaName: '' }, { mediaName: 'fpp-tests-b.mp3', slot: 4 }] }, pause(5)]);
  await page.goto('/index.php');
  await pick(page, NAME);
  await expect(rows(page)).toHaveCount(2);
  const badge = rows(page).nth(0).locator('.psiExtraMedia');
  await expect(badge).toContainText('fpp-tests-a.mp4 (slot 2), fpp-tests-b.mp3 (slot 4)');
  await expect(badge).toHaveAttribute('title', 'Also plays fpp-tests-a.mp4 on stream slot 2 | Also plays fpp-tests-b.mp3 on stream slot 4');
  await expect(rows(page).nth(1).locator('.psiExtraMedia')).toHaveCount(0);
});

test.describe('a playlist from an older FPP', () => {
  // Regression: e1752fc5c.
  // MQTT and Volume entries became FPP Commands, and their types are gone.  The
  // editor converts them; the status page threw on one and listed nothing.
  for (const [mode, setting, box] of [['simple', '0', '.psiDataSimple'], ['verbose', '1', '.psiData']] as const)
  test(`with entry types FPP no longer has still has its entries listed when it is picked, with ${mode} details`, async ({ page, request }) => {
    await request.put('/api/settings/verbosePlaylistItemDetails', { data: setting });
    await store(request, OTHER, [pause(5)]);
    await store(request, NAME, [pause(5), { type: 'mqtt', enabled: 1, playOnce: 0, topic: 'fpp-tests/<b>door', message: 'open' },
      { type: 'volume', enabled: 1, playOnce: 0, volume: 0 }, { type: 'fppTests<i>Kind', enabled: 1, playOnce: 0, what: 'thing' }, pause(6)]);
    await page.goto('/index.php');
    // The control: today's entries are listed.
    await pick(page, OTHER);
    await expect(rows(page)).toHaveCount(1);
    await pick(page, NAME);
    await expect(rows(page)).toHaveCount(5);
    const said = rows(page).locator(box);
    await expect(rows(page).nth(1).locator('.psiHeader')).toContainText('MQTT:*');
    await expect(said.nth(1)).toContainText('fpp-tests/<b>door');
    await expect(said.nth(1)).toContainText('open');
    await expect(rows(page).nth(2).locator('.psiHeader')).toContainText('Volume:*');
    await expect(said.nth(2)).toContainText('0');
    // Only the two the editor converts are marked as such.
    await expect(rows(page).nth(3).locator('.psiHeader')).toContainText('fppTests<i>Kind:');
    await expect(rows(page).nth(3).locator('.psiHeader')).not.toContainText('*');
    await expect(said.nth(3)).toContainText('thing');
    await expect(page.locator('#deprecationWarning')).toBeVisible();
  });
});
