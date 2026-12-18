import { test, expect } from './fixtures';

// Parts of the Playlists page that the page's PHP used to build, and its
// script now does: the playlist a link's ?playlist= names, opened in the
// editor, and the editor's entry Type list.

const NAMES = ['fpp-tests-linked', "fpp-tests Rock & Roll's"];
const OTHER = 'fpp-tests-aaa-first';

function playlist(name: string) {
  return { name, version: 4, desc: '', repeat: 0, loopCount: 0, leadIn: [], leadOut: [], playlistInfo: {},
    mainPlaylist: [{ type: 'pause', enabled: 1, playOnce: 0, duration: 5 }] };
}

test.beforeEach(async ({ request }) => {
  // One that sorts first, so opening the first in the list is not mistaken
  // for opening the one linked to.
  for (const n of [OTHER, ...NAMES]) {
    const r = await request.post(`/api/playlist/${encodeURIComponent(n)}`, { data: playlist(n) });
    expect(r.ok(), await r.text()).toBe(true);
  }
});
test.afterEach(async ({ request }) => {
  for (const n of [OTHER, ...NAMES]) await request.delete(`/api/playlist/${encodeURIComponent(n)}`);
});

for (const name of NAMES) {
  test(`a link with ?playlist= opens that playlist in the editor: "${name}"`, async ({ page }) => {
    // Regression: e289e25b3.  The page picked the playlist before the list of
    // them had loaded, so no link opened one (the fpp-PictureFrame plugin
    // sends users to one); and ?playlist= went into its script through
    // htmlspecialchars(), so an '&' or a quote in the name arrived as
    // "&amp;" or "&#039;".
    await page.goto(`/playlists.php?playlist=${encodeURIComponent(name)}`);
    await expect(page.locator('#playlistEditor')).toHaveClass(/hasPlaylistDetailsLoaded/, { timeout: 15_000 });
    await expect(page.locator('#playlistSelect')).toHaveValue(name);
    await expect(page.locator('#txtPlaylistName')).toHaveValue(name);
  });
}

test('a link to a playlist that is not there leaves the editor closed', async ({ page }) => {
  await page.goto(`/playlists.php?playlist=${encodeURIComponent('fpp-tests-no-such-playlist')}`);
  await expect(page.locator('.playlistCard h3', { hasText: OTHER })).toBeVisible();
  await expect(page.locator('#playlistEditor')).not.toHaveClass(/hasPlaylistDetailsLoaded/);
});

test("the editor's Type list is the entry types that are not deprecated, in order, with Both the default", async ({ page, request }) => {
  // Built in the browser since e289e25b3, as the page's PHP built it: from
  // playlistEntryTypes.json, the long description where there is one, and
  // Both marked selected (the page picks another type itself once loaded).
  const types = await (await request.get('/playlistEntryTypes.json')).json();
  const want = Object.values(types as Record<string, any>)
    .filter((t) => !t.deprecated)
    .map((t) => [t.name, t.longDescription ?? t.description]);
  expect(want.length).toBeGreaterThan(5);
  await page.goto('/playlists.php');
  const options = page.locator('#pe_type option');
  await expect(options).toHaveCount(want.length);
  const got = await options.evaluateAll((os) => os.map((o) => [(o as HTMLOptionElement).value, o.textContent]));
  expect(got).toEqual(want);
  const defaults = await options.evaluateAll((os) => os.filter((o) => (o as HTMLOptionElement).defaultSelected)
    .map((o) => (o as HTMLOptionElement).value));
  expect(defaults).toEqual(['both']);
});
