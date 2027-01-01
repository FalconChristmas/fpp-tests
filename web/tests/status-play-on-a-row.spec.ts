import { test, expect } from './fixtures';
import type { APIRequestContext, Page } from '@playwright/test';

// Play on the status page starts the row that is selected in the list of the
// playlist's items.  The entries are pauses, told apart by their length.
//
// Fixed by 7fb2a8247f: the page sent the number of the row as the item of
// Start Playlist At Item, which counts the items of the playlist file. The list
// has the entries of a sub-playlist one by one, and a playing playlist in the
// order it was shuffled in.

const NAME = 'fpp-tests-play-row';
const SUB = `${NAME}-sub`;
const OUTER = `${NAME}-outer`;
const EMPTY = `${NAME}-empty`;
const pause = (duration: number) => ({ type: 'pause', enabled: 1, playOnce: 0, duration });
const playlist = (name: string) => ({ type: 'playlist', enabled: 1, playOnce: 0, name });
const sub = playlist(SUB);

async function store(request: APIRequestContext, name: string, mainPlaylist: object[], random = 0, leadIn: object[] = [], leadOut: object[] = []) {
  const r = await request.post(`/api/playlist/${name}`, { data: { name, version: 4, desc: '', repeat: 0, loopCount: 0, random,
    leadIn, mainPlaylist, leadOut, playlistInfo: {} } });
  expect(r.ok()).toBe(true);
}
const current = async (request: APIRequestContext) => (await (await request.get('/api/fppd/status')).json()).current_playlist;
const stop = async (request: APIRequestContext) => {
  await request.post('/api/playlists/stop');
  await expect.poll(async () => (await current(request)).playlist, { timeout: 10_000 }).toBe('');
};
// Room for the whole list: scrolled, the player controls are there twice (pinned).
test.use({ viewport: { width: 1280, height: 2400 } });

test.afterEach(async ({ request }) => {
  await stop(request);
  for (const n of [NAME, SUB, OUTER, EMPTY]) await request.delete(`/api/playlist/${n}`);
});

const rowsOf = (page: Page) => page.locator('#tblPlaylistDetails tr.playlistRow');
// The lengths of the pauses in the rows, as shown.
const shown = async (page: Page) => (await rowsOf(page).allInnerTexts()).map((t) => Number(/\b(30\d)\b/.exec(t)?.[1]));

// The page is open before the playlist starts: opened while it plays, the page
// can leave the dropdown empty, and Play has nothing to start (fpp#3419).
async function open(page: Page) {
  await page.goto('/index.php');
  await expect(page.locator(`#playlistSelect option[value="${NAME}"]`)).toHaveCount(1, { timeout: 15_000 });
}
async function start(request: APIRequestContext) {
  await request.post('/api/command', { data: { command: 'Start Playlist', args: [NAME, 'false', 'false'] } });
  await expect.poll(async () => (await current(request)).playlist, { timeout: 10_000 }).toBe(NAME);
}

// The lengths of the pauses fppd has loaded, in the order it plays them in.
async function loaded(request: APIRequestContext) {
  const c = await (await request.get('/api/fppd/playlist/config')).json();
  return ['leadIn', 'mainPlaylist', 'leadOut'].flatMap((s) => c[s] || []).map((e: any) => e.duration as number);
}

// Select row n, press Play; the length of the pause that plays then.
async function playRow(page: Page, request: APIRequestContext, n: number) {
  await rowsOf(page).nth(n).click();
  await expect(rowsOf(page).nth(n)).toHaveClass(/playlistSelectedEntry/);
  const sent = page.waitForResponse((r) => r.url().endsWith('/api/command') && r.request().method() === 'POST');
  await page.locator('#btnPlay').click();
  expect((await sent).ok()).toBe(true);
  await expect.poll(async () => (await current(request)).playlist, { timeout: 10_000 }).toBe(NAME);
  const { index } = await current(request);
  return (await loaded(request))[Number(index) - 1];
}

// Several sub-playlists, in every section, one inside another, an empty one and
// one that is not there.  With them the rows show these pauses:
const SECTIONS = {
  leadIn: [playlist(EMPTY), pause(300), sub],
  main: [playlist(OUTER), pause(304), playlist(`${NAME}-missing`), sub, playlist(EMPTY), pause(305)],
  leadOut: [pause(306), playlist(OUTER)],
};
const OUTER_ROWS = [307, 301, 302, 303, 308];
const SECTIONS_ROWS = [300, 301, 302, 303, ...OUTER_ROWS, 304, 301, 302, 303, 305, 306, ...OUTER_ROWS];

for (const playing of [false, true]) {
  for (const [what, main, rows] of [
    ['of single items', [301, 302, 303, 304, 305].map(pause), [301, 302, 303, 304, 305]],
    ['with a sub-playlist', [sub, pause(304), pause(305)], [301, 302, 303, 304, 305]],
    ['with sub-playlists in every section', SECTIONS, SECTIONS_ROWS],
  ] as const) {
    test(`Play starts the selected row of a playlist ${what}, ${playing ? 'while it plays' : 'when nothing plays'}`, async ({ page, request }) => {
      test.setTimeout(180_000);
      await store(request, SUB, [pause(302)], 0, [pause(301)], [pause(303)]);
      await store(request, OUTER, [pause(307), sub, pause(308)]);
      await store(request, EMPTY, []);
      if ('leadIn' in main) await store(request, NAME, main.main, 0, main.leadIn, main.leadOut);
      else await store(request, NAME, [...main]);
      const got: number[] = [];
      for (let n = 0; n < rows.length; n++) {
        await stop(request);
        await open(page);
        if (playing) await start(request);
        else await page.selectOption('#playlistSelect', NAME);
        await expect.poll(() => shown(page), { timeout: 15_000 }).toEqual([...rows]);
        await expect(page.locator('#playlistSelect')).toHaveValue(NAME, { timeout: 10_000 });
        // By its place: the same pause can be in several rows.
        await playRow(page, request, n);
        got.push(Number((await current(request)).index));
        await page.goto('about:blank');
      }
      expect(got, 'the row that plays, for each selected row').toEqual(rows.map((_, n) => n + 1));
    });
  }
}

for (const random of [0, 1, 2]) {
  test(`Play starts the selected row of the playing playlist, with Randomize ${['off', 'once', 'on every loop'][random]}`, async ({ page, request }) => {
    const file = [301, 302, 303, 304, 305, 306];
    await store(request, NAME, file.map(pause), random);
    await open(page);
    await start(request);
    // The order fppd plays them in; a shuffle that came out nearly as the file is drawn again.
    const order = () => loaded(request);
    while (random && (await order()).filter((d, i) => d !== file[i]).length < 4) {
      await stop(request);
      await open(page);
      await start(request);
    }
    const now = await order();
    await expect.poll(() => shown(page), { timeout: 15_000 }).toEqual(now);
    await expect(page.locator('#playlistSelect')).toHaveValue(NAME, { timeout: 10_000 });
    // The last row whose item has another number in the file.
    const n = random ? now.findLastIndex((d, i) => d !== file[i]) : 3;
    const plays = await playRow(page, request, n);
    expect(plays, `row ${n + 1} of ${now}`).toBe(now[n]);
    await page.goto('about:blank');
  });
}

for (const random of [1, 2]) {
  test(`Play starts the selected row when nothing plays, with Randomize ${['', 'once', 'on every loop'][random]}`, async ({ page, request }) => {
    test.setTimeout(120_000);
    await store(request, SUB, [pause(302), pause(303)]);
    await store(request, NAME, [pause(301), sub, pause(304), pause(305), pause(306)], random);
    // The first row several times: it started a random one, so it can be right by chance.
    const got: string[] = [];
    const rows = [0, 0, 0, 0, 0, 2, 3, 5];
    for (const n of rows) {
      await stop(request);
      await open(page);
      await page.selectOption('#playlistSelect', NAME);
      await expect.poll(() => shown(page), { timeout: 15_000 }).toEqual([301, 302, 303, 304, 305, 306]);
      got.push(`${301 + n}: ${await playRow(page, request, n)}`);
      await page.goto('about:blank');
    }
    expect(got, 'the pause in the selected row: the pause that plays').toEqual(rows.map((n) => `${301 + n}: ${301 + n}`));
  });
}

// The number of that row was kept, and Play started the new playlist at it.
for (const [n, what] of [[1, 'that the new list has too'], [4, 'past the end of the new list']] as const) {
  test(`a row clicked while another playlist is loading is not selected in it, a row ${what}`, async ({ page, request }) => {
    await store(request, NAME, [301, 302, 303, 304, 305].map(pause));
    await store(request, OUTER, [pause(307), pause(308)]);
    let load = () => {};
    const loading = new Promise<void>((r) => { load = r; });
    await page.route(`**/api/playlist/${OUTER}?mergeSubs=1`, async (route) => {
      await loading;
      await route.continue();
    });
    await open(page);
    await page.selectOption('#playlistSelect', NAME);
    await expect.poll(() => shown(page), { timeout: 15_000 }).toEqual([301, 302, 303, 304, 305]);
    await page.selectOption('#playlistSelect', OUTER);
    await rowsOf(page).nth(n).click();
    await expect(rowsOf(page).nth(n)).toHaveClass(/playlistSelectedEntry/);
    load();
    await expect.poll(() => shown(page), { timeout: 15_000 }).toEqual([307, 308]);
    await expect(page.locator('#tblPlaylistDetails .playlistSelectedEntry')).toHaveCount(0);
    // As with no row selected: from the top.
    await page.locator('#btnPlay').click();
    await expect.poll(async () => (await current(request)).playlist, { timeout: 10_000 }).toBe(OUTER);
    expect((await current(request)).index).toBe('1');
    await page.goto('about:blank');
  });
}

test('Play with no row selected starts a shuffled playlist with a random entry', async ({ page, request }) => {
  test.setTimeout(120_000);
  await store(request, NAME, [301, 302, 303, 304, 305, 306].map(pause), 1);
  const first = new Set<number>();
  for (let i = 0; i < 12 && first.size < 2; i++) {
    await stop(request);
    await open(page);
    await page.selectOption('#playlistSelect', NAME);
    await expect(rowsOf(page)).toHaveCount(6, { timeout: 15_000 });
    await page.locator('#btnPlay').click();
    await expect.poll(async () => (await current(request)).playlist, { timeout: 10_000 }).toBe(NAME);
    first.add((await loaded(request))[Number((await current(request)).index) - 1]);
    await page.goto('about:blank');
  }
  expect(first.size, 'every start was with the same entry').toBeGreaterThan(1);
});

test('the merged playlist has the numbers that start each entry', async ({ request }) => {
  await store(request, SUB, [pause(302)], 0, [pause(301)], [pause(303)]);
  await store(request, OUTER, [pause(307), sub, { type: 'nonsense', enabled: 1, playOnce: 0 }, pause(308)]);
  await store(request, EMPTY, []);
  await store(request, NAME, SECTIONS.main, 0, SECTIONS.leadIn, SECTIONS.leadOut);
  const merged = await (await request.get(`/api/playlist/${NAME}?mergeSubs=1`)).json();
  const numbers = (entries: any[]) => entries.map((e) => [e.item, e.subItem, e.duration]);
  const inner = (item: number, n = 0) => [301, 302, 303].map((d, i) => [item, n + i + 1, d]);
  // The entry of an unknown type is listed, and counted.
  const outer = (item: number) => [[item, 1, 307], ...inner(item, 1), [item, 5, undefined], [item, 6, 308]];
  expect(numbers(merged.leadIn)).toEqual([[2, 1, 300], ...inner(3)]);
  expect(numbers(merged.mainPlaylist)).toEqual([...outer(4), [5, 1, 304], ...inner(7), [9, 1, 305]]);
  expect(numbers(merged.leadOut)).toEqual([[10, 1, 306], ...outer(11)]);
  // As saved without mergeSubs.
  const plain = await (await request.get(`/api/playlist/${NAME}`)).json();
  expect(plain.mainPlaylist).toEqual(SECTIONS.main);
});
