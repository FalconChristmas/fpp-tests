import { test, expect } from './fixtures';
import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { container, inPlayer } from './container';
import { putFile } from './settings-file';
import { answerUpdateCheck } from './standin-http';
import { fseqV2 } from './fseq';

// Add To Playlist from the Sequences and Scripts tabs.  A sequence is paired
// with a song or video in the Music and Videos tabs: the file its own header
// names (the "mf" variable header: the path xLights had the audio at), then
// that name as an upload stores it (Rock'n -> Rockn), then that name with any
// extension fppd plays, then the sequence's own name with any extension fppd
// plays.  Of several, .mp3 wins, then .mp4, then the first by name; other files
// there (cover art, lyrics) are never paired.  Its length is its frames times
// its step time.  A script becomes a Run Script command.  From the Music tab, a
// song pairs with the sequence of the same name, in any case of .fseq.
// (filemanager-bulk-add.spec.ts: the Music tab, and Don't automatch.)

test.skip(!container, 'seeds sequences and media and reads the saved playlist inside the run-web.sh container');

const MEDIA = '/home/fpp/media';
const P = 'fpp-tests-bas';
const PLAYLIST = `${P}-list`;

const sh = (script: string) => inPlayer('sh', '-c', script);

let uiLevel = '0';

test.beforeEach(async ({ page, request }) => {
  uiLevel = String((await (await request.get('/api/settings/uiLevel')).json()).value ?? '0');
  // Basic level: no Don't automatch checkbox, so a saved one changes nothing.
  expect((await request.put('/api/settings/uiLevel', { data: '0' })).ok()).toBe(true);
  await answerUpdateCheck(page);
  const r = await request.post(`/api/playlist/${PLAYLIST}`, {
    data: { name: PLAYLIST, version: 3, repeat: 0, loopCount: 0, empty: true, desc: '', random: 0,
      leadIn: [], mainPlaylist: [], leadOut: [], playlistInfo: { total_duration: 0, total_items: 0 } },
  });
  expect(r.ok(), await r.text()).toBe(true);
});

test.afterEach(async ({ request }) => {
  sh(`rm -f ${MEDIA}/sequences/${P}-* ${MEDIA}/music/${P}-* ${MEDIA}/videos/${P}-* ${MEDIA}/scripts/${P}-* ` +
    `${MEDIA}/playlists/${PLAYLIST}.json`);
  await request.put('/api/settings/uiLevel', { data: uiLevel || '0' });
});

function row(page: Page, table: string, name: string) {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return page.locator(`#tbl${table} tbody tr`).filter({ has: page.locator('td', { hasText: new RegExp(`^${esc}$`) }) });
}

async function bulkAdd(page: Page, tab: string, table: string, files: string[]) {
  await page.goto(`/filemanager.php?fpp-tests=${Date.now()}`);
  // The pairing reads the Music and Videos listings: wait for them too.
  await expect(page.locator('#tblMusic tbody tr').first()).toBeAttached();
  await page.locator(`#tab-${tab}-tab`).click();
  for (const [i, f] of files.entries()) await row(page, table, f).click({ modifiers: i ? ['ControlOrMeta'] : [] });
  await page.locator(`#tab-${tab} input[value="Add To Playlist"]`).click();
  const dialog = page.locator('#bulkAdd');
  await expect(dialog).toBeVisible();
  await dialog.locator('#bulkAddPlaylist').selectOption(PLAYLIST);
  return dialog;
}

const saved = () => JSON.parse(sh(`cat ${MEDIA}/playlists/${PLAYLIST}.json`));

// What each row of the dialog will add: [file, media, entry type].
const listed = (dialog: Locator) => dialog.locator('#bulkAddList tr').evaluateAll((trs) => trs.map((tr) => {
  const f = tr.querySelector('td.file')!;
  return [f.getAttribute('file'), f.getAttribute('media'), tr.querySelector('td.type')!.getAttribute('etype')];
}));

test('each sequence is paired with the song or video its header names, and timed by its frames', async ({ page }) => {
  const seq = (n: string) => `${P}-${n}.fseq`;
  // Paired: the exact file named (from a Windows path) ...
  putFile(`${MEDIA}/sequences/${seq('exact')}`, fseqV2({ stepMs: 50, channels: 3, frames: 1200, media: `C:\\Shows\\Audio\\${P}-exact.wav` }));
  sh(`printf x > ${MEDIA}/music/${P}-exact.wav`);
  // ... the same name as an .MP3, when the .wav it was made with isn't here ...
  putFile(`${MEDIA}/sequences/${seq('upper')}`, fseqV2({ stepMs: 25, channels: 3, frames: 2400, media: `/home/me/${P}-upper.wav` }));
  sh(`printf x > ${MEDIA}/music/${P}-upper.MP3`);
  // ... and a video, as an .mp4.
  putFile(`${MEDIA}/sequences/${seq('film')}`, fseqV2({ stepMs: 50, channels: 3, frames: 200, media: `${P}-film.mov` }));
  sh(`printf x > ${MEDIA}/videos/${P}-film.mp4`);
  // Not paired: no media named, or one that isn't here under any name, and no
  // song named like the sequence either.
  putFile(`${MEDIA}/sequences/${seq('none')}`, fseqV2({ stepMs: 50, channels: 3, frames: 100 }));
  putFile(`${MEDIA}/sequences/${seq('gone')}`, fseqV2({ stepMs: 50, channels: 3, frames: 100, media: `${P}-gone.ogg` }));

  const names = ['exact', 'film', 'gone', 'none', 'upper'].map(seq);
  const dialog = await bulkAdd(page, 'sequence', 'Sequences', names);
  const rows = dialog.locator('#bulkAddList tr');
  await expect(rows).toHaveCount(5);
  await expect(dialog.locator('#bulkAddType')).toHaveText('Sequences');
  // No checkbox at the Basic level.
  await expect(dialog.locator('#bulkAddNoAutomatch')).toHaveCount(0);

  const shown = await rows.evaluateAll((trs) => trs.map((tr) => {
    const f = tr.querySelector('td.file')!, t = tr.querySelector('td.type')!;
    return { text: f.textContent, media: f.getAttribute('media'), duration: Number(f.getAttribute('duration')),
      etype: t.getAttribute('etype'), length: tr.querySelectorAll('td')[2].textContent };
  }));
  expect(shown).toEqual([
    { text: `${seq('exact')} (${P}-exact.wav)`, media: `${P}-exact.wav`, duration: 60, etype: 'both', length: '01m:00s' },
    { text: `${seq('film')} (${P}-film.mp4)`, media: `${P}-film.mp4`, duration: 10, etype: 'both', length: '00m:10s' },
    { text: seq('gone'), media: '', duration: 5, etype: 'sequence', length: expect.any(String) },
    { text: seq('none'), media: '', duration: 5, etype: 'sequence', length: expect.any(String) },
    { text: `${seq('upper')} (${P}-upper.MP3)`, media: `${P}-upper.MP3`, duration: 60, etype: 'both', length: expect.any(String) },
  ]);

  // Into the lead-in, and the playlist's totals with them.
  await dialog.locator('#bulkAddPlaylistSection').selectOption('leadIn');
  await dialog.locator('#bulkAddAddButton').click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('#jGrowl')).toContainText('Playlist updated');
  const pl = saved();
  expect(pl.mainPlaylist).toEqual([]);
  expect(pl.leadIn.map((e: any) => [e.type, e.sequenceName, e.mediaName, e.duration])).toEqual([
    ['both', seq('exact'), `${P}-exact.wav`, 60],
    ['both', seq('film'), `${P}-film.mp4`, 10],
    ['sequence', seq('gone'), undefined, 5],
    ['sequence', seq('none'), undefined, 5],
    ['both', seq('upper'), `${P}-upper.MP3`, 60],
  ]);
  expect(pl.empty).toBe(false);
  expect(pl.playlistInfo).toMatchObject({ total_items: 5, total_duration: 140 });
});

/**
 * Regression: FalconChristmas/fpp#3233 follow-up, in adaa0c002.  A sequence
 * whose header names no song, names one that isn't here, or names only a
 * folder was added sequence-only, even with a song named like the sequence
 * right there; the playlist editor paired those.  Now File Manager does too.
 */
test('a sequence whose header names no song here is paired with a song named like it', async ({ page }) => {
  const seq = (n: string) => `${P}-${n}.fseq`;
  // No mf header at all.
  putFile(`${MEDIA}/sequences/${seq('none')}`, fseqV2({ stepMs: 50, channels: 3, frames: 100 }));
  sh(`printf x > ${MEDIA}/music/${P}-none.mp3`);
  // An mf song that isn't on the player (under any extension).
  putFile(`${MEDIA}/sequences/${seq('gone')}`, fseqV2({ stepMs: 50, channels: 3, frames: 100, media: `C:\\Shows\\${P}-elsewhere.mp3` }));
  sh(`printf x > ${MEDIA}/music/${P}-gone.ogg`);
  // An mf that is only a folder: no file name to try, so it mustn't stop the fallback.
  putFile(`${MEDIA}/sequences/${seq('dir')}`, fseqV2({ stepMs: 50, channels: 3, frames: 100, media: 'C:\\Audio\\' }));
  sh(`printf x > ${MEDIA}/music/${P}-dir.wav`);

  const dialog = await bulkAdd(page, 'sequence', 'Sequences', ['dir', 'gone', 'none'].map(seq));
  await expect(dialog.locator('#bulkAddList tr')).toHaveCount(3);
  expect(await listed(dialog)).toEqual([
    [seq('dir'), `${P}-dir.wav`, 'both'],
    [seq('gone'), `${P}-gone.ogg`, 'both'],
    [seq('none'), `${P}-none.mp3`, 'both'],
  ]);

  await dialog.locator('#bulkAddAddButton').click();
  await expect(page.locator('#jGrowl')).toContainText('Playlist updated');
  expect(saved().mainPlaylist.map((e: any) => [e.type, e.sequenceName, e.mediaName])).toEqual([
    ['both', seq('dir'), `${P}-dir.wav`],
    ['both', seq('gone'), `${P}-gone.ogg`],
    ['both', seq('none'), `${P}-none.mp3`],
  ]);
});

/**
 * Regression: FalconChristmas/fpp#3233 follow-up, in adaa0c002.  An upload
 * strips characters such as ' from a song's name, so the song an xLights
 * header names (Rock'n.mp3) is stored as Rockn.mp3.  fppd and Sequence Info
 * found it; Add To Playlist added the sequence on its own.  The header's song
 * also comes before one merely named like the sequence.
 */
test("the header's song is found under the name an upload stores it as", async ({ page }) => {
  const seq = `${P}-rock.fseq`;
  putFile(`${MEDIA}/sequences/${seq}`, fseqV2({ stepMs: 50, channels: 3, frames: 100, media: `C:\\Shows\\${P}-rock'n.mp3` }));
  sh(`printf x > ${MEDIA}/music/${P}-rockn.mp3 && printf x > ${MEDIA}/music/${P}-rock.mp3`);

  const dialog = await bulkAdd(page, 'sequence', 'Sequences', [seq]);
  await expect(dialog.locator('#bulkAddList tr')).toHaveCount(1);
  expect(await listed(dialog)).toEqual([[seq, `${P}-rockn.mp3`, 'both']]);
});

/**
 * Feature: FalconChristmas/fpp#3233 follow-up, in adaa0c002.  Only files fppd
 * plays are paired: cover art or lyrics kept next to a song never are.  Of
 * several songs with the sequence's name, .mp3 is picked, then .mp4, whatever
 * order the Music and Videos lists are in.  (These sequences name no song,
 * which used to leave every one of them sequence-only.)
 */
test('only a file fppd plays is paired, and an .mp3 before an .mp4 before the rest', async ({ page }) => {
  const seq = (n: string) => `${P}-${n}.fseq`;
  for (const n of ['v', 'w', 'x', 'y']) {
    putFile(`${MEDIA}/sequences/${seq(n)}`, fseqV2({ stepMs: 50, channels: 3, frames: 100 }));
  }
  // .mp4 (Videos) over .ogg (Music, listed first).
  sh(`printf x > ${MEDIA}/music/${P}-v.ogg && printf x > ${MEDIA}/videos/${P}-v.mp4`);
  // .mp3 over .mp4.
  sh(`printf x > ${MEDIA}/music/${P}-w.mp3 && printf x > ${MEDIA}/videos/${P}-w.mp4`);
  // The song, not its cover art (which sorts first).
  sh(`printf x > ${MEDIA}/music/${P}-x.jpg && printf x > ${MEDIA}/music/${P}-x.ogg`);
  // Lyrics alone: nothing to pair.
  sh(`printf x > ${MEDIA}/music/${P}-y.lrc`);

  const dialog = await bulkAdd(page, 'sequence', 'Sequences', ['v', 'w', 'x', 'y'].map(seq));
  await expect(dialog.locator('#bulkAddList tr')).toHaveCount(4);
  expect(await listed(dialog)).toEqual([
    [seq('v'), `${P}-v.mp4`, 'both'],
    [seq('w'), `${P}-w.mp3`, 'both'],
    [seq('x'), `${P}-x.ogg`, 'both'],
    [seq('y'), '', 'sequence'],
  ]);
});

/**
 * Regression: FalconChristmas/fpp#3233 follow-up, in adaa0c002.  From the
 * Music tab a song was paired only with a sequence ending in a lower-case
 * .fseq; one saved as Song.FSEQ (which the Sequences tab lists, and fppd
 * plays) left the song media-only.
 */
test('from the Music tab, a song pairs with its sequence whatever the case of .fseq', async ({ page }) => {
  const song = `${P}-z.mp3`, seq = `${P}-z.FSEQ`;
  putFile(`${MEDIA}/sequences/${seq}`, fseqV2({ stepMs: 50, channels: 3, frames: 100 }));
  sh(`printf x > ${MEDIA}/music/${song}`);

  await page.goto(`/filemanager.php?fpp-tests=${Date.now()}`);
  // The pairing reads the Sequences listing: wait for the sequence in it.
  await expect(row(page, 'Sequences', seq)).toBeAttached();
  await page.locator('#tab-audio-tab').click();
  await row(page, 'Music', song).click();
  await page.locator('#tab-audio input[value="Add To Playlist"]').click();
  const dialog = page.locator('#bulkAdd');
  await expect(dialog).toBeVisible();
  await dialog.locator('#bulkAddPlaylist').selectOption(PLAYLIST);
  await expect(dialog.locator('#bulkAddType')).toHaveText('Music');
  await expect(dialog.locator('#bulkAddList tr')).toHaveCount(1);
  expect(await listed(dialog)).toEqual([[seq, song, 'both']]);

  await dialog.locator('#bulkAddAddButton').click();
  await expect(page.locator('#jGrowl')).toContainText('Playlist updated');
  expect(saved().mainPlaylist.map((e: any) => [e.type, e.sequenceName, e.mediaName])).toEqual([['both', seq, song]]);
});

test('a script is added as a Run Script command, and Cancel adds nothing', async ({ page }) => {
  const script = `${P}-lights.sh`;
  sh(`printf '#!/bin/sh\\necho hi\\n' > ${MEDIA}/scripts/${script}`);
  let dialog = await bulkAdd(page, 'scripts', 'Scripts', [script]);
  const cell = dialog.locator('#bulkAddList td.type');
  await expect(cell).toHaveAttribute('etype', 'command');
  await expect(cell).toContainText('(Run Script)');
  // Nothing to pair, so no checkbox at any level.
  await expect(dialog.locator('#bulkAddNoAutomatch')).toHaveCount(0);

  await dialog.locator('#bulkAddCancelButton').click();
  await expect(dialog).toBeHidden();
  expect(saved().mainPlaylist).toEqual([]);

  dialog = await bulkAdd(page, 'scripts', 'Scripts', [script]);
  await dialog.locator('#bulkAddAddButton').click();
  await expect(page.locator('#jGrowl')).toContainText('Playlist updated');
  expect(saved().mainPlaylist).toEqual([
    expect.objectContaining({ type: 'command', command: 'Run Script', args: [script, '', ''], enabled: 1, playOnce: 0 }),
  ]);
});
