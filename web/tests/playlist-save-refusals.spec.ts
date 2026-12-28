import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { MEDIA, exists, putFile, readFile } from './settings-file';

// POST /api/playlist/<name> is the playlist editor's Save: the body replaces
// the playlist file (www/api/controllers/playlist.php playlist_update).  What
// it does with a request that carries no playlist, and with a name that is
// not one.  The playlist file is read back after every request.

test.skip(!container, 'seeds and reads the playlist file inside the run-web.sh container');

const NAME = 'fpp-tests-save-refusals';
const FILE = `${MEDIA}/playlists/${NAME}.json`;
const pause = (duration: number) => ({ type: 'pause', enabled: 1, playOnce: 0, duration });
const SEEDED = JSON.stringify({
  name: NAME, version: 4, desc: 'the show', repeat: 0, loopCount: 0,
  leadIn: [], mainPlaylist: [pause(5), pause(6)], leadOut: [],
  playlistInfo: { total_duration: 11, total_items: 2 },
}, null, 4);
const raw = (body: string) => ({ data: Buffer.from(body), headers: { 'Content-Type': 'application/json' } });

const clean = () => inPlayer('sh', '-c', `rm -f -- "${MEDIA}"/playlists/*fpp-tests-save-refusals* "${MEDIA}"/*fpp-tests-save-refusals*`);
test.beforeEach(() => { clean(); putFile(FILE, SEEDED); });
test.afterEach(clean);

test('the control: a save replaces the playlist with what was posted, and keeps its totals', async ({ request }) => {
  const r = await request.post(`/api/playlist/${NAME}`, { data: {
    name: NAME, version: 4, desc: 'changed', repeat: 1, loopCount: 0, leadIn: [pause(2)], mainPlaylist: [pause(9)], leadOut: [],
  } });
  expect(r.status()).toBe(200);
  const stored = JSON.parse(readFile(FILE));
  expect(stored).toMatchObject({ name: NAME, desc: 'changed', repeat: 1, leadIn: [pause(2)], mainPlaylist: [pause(9)], leadOut: [] });
  expect(stored.playlistInfo).toMatchObject({ leadIn_items: 1, mainPlaylist_items: 1, total_items: 2, total_duration: 11 });
});

test('a name with a path in it is refused for a save, a create and a delete', async ({ request }) => {
  const bad = `x%5C${NAME}`;
  for (const r of [
    await request.post(`/api/playlist/${bad}`, { data: { name: 'x', mainPlaylist: [] } }),
    await request.delete(`/api/playlist/${bad}`),
    await request.post('/api/playlists', { data: { name: `..\\${NAME}`, mainPlaylist: [] } }),
    await request.post('/api/playlists', { data: { mainPlaylist: [] } }),
  ]) {
    expect(r.status(), r.url()).toBe(400);
    expect(await r.json(), r.url()).toEqual({ Status: 'Error', Message: 'Invalid playlist name.' });
  }
  // A read of such a name finds nothing.
  expect((await request.get(`/api/playlist/${bad}`)).status()).toBe(404);
  expect(readFile(FILE)).toBe(SEEDED);
  expect(inPlayer('sh', '-c', `ls -A "${MEDIA}" "${MEDIA}/playlists" | grep -c save-refusals || true`).trim(), 'only the seeded file').toBe('1');
});

test('deleting a playlist that is not there says so, and deleting one removes it', async ({ request }) => {
  let r = await request.delete(`/api/playlist/${NAME}-none`);
  expect(await r.json()).toEqual({ Status: 'Error', Message: `Playlist '${NAME}-none' does not exist.` });
  expect(exists(FILE)).toBe(true);
  r = await request.delete(`/api/playlist/${NAME}`);
  expect(await r.json()).toEqual({ Status: 'OK', Message: '' });
  expect(exists(FILE)).toBe(false);
});

test('a delete that removes nothing answers 404 or 500, not 200', async ({ request }) => {
  // Regression: 9c338facb (fpp#3279, "fix(api): DELETE /api/playlist answers 404
  // or 500 when nothing was deleted").  Both were a 200 with the error only in
  // the body, which the Playlists page's Delete and Rename took for success.
  // unlink() can't remove a directory, even as root (php-fpm is root here), so
  // one where a playlist's file would be is a playlist whose delete fails.
  const DIR = `${MEDIA}/playlists/${NAME}-dir.json`;
  inPlayer('mkdir', DIR);
  try {
    const missing = await request.delete(`/api/playlist/${NAME}-none`);
    const stuck = await request.delete(`/api/playlist/${NAME}-dir`);
    const deleted = await request.delete(`/api/playlist/${NAME}`);
    expect({ missing: missing.status(), stuck: stuck.status(), deleted: deleted.status() })
      .toEqual({ missing: 404, stuck: 500, deleted: 200 });
    expect(await stuck.json()).toEqual({ Status: 'Error', Message: 'Unable to delete Playlist.' });
    expect(exists(DIR)).toBe(true);
    expect(exists(FILE)).toBe(false);
  } finally {
    inPlayer('rm', '-rf', DIR);
  }
});

for (const [what, opts] of [
  ['no body', {}],
  ['a body cut short', raw(SEEDED.slice(0, 120))],
  ['a body that is a number', raw('7')],
] as const) {
  test(`a save with ${what} does not empty the playlist`, async ({ request }) => {
    // Regression: 6e3da8bcd ("fix(api): a playlist save with no playlist in the request is refused").
    const r = await request.post(`/api/playlist/${NAME}`, opts);
    expect(readFile(FILE), `the playlist was replaced (answer ${r.status()} ${(await r.text()).slice(0, 120)})`).toBe(SEEDED);
    expect(r.status()).toBeGreaterThanOrEqual(400);
  });
}

test('a save whose sections are not lists is refused as a bad playlist', async ({ request }) => {
  // Regression: 6e3da8bcd ("fix(api): a playlist save with no playlist in the request is refused").
  const r = await request.post(`/api/playlist/${NAME}`, { data: { name: NAME, leadIn: 5, mainPlaylist: 'all of it' } });
  const text = await r.text();
  expect(readFile(FILE), 'the control: this one is not written').toBe(SEEDED);
  expect(text).not.toContain('Fatal error');
  expect(r.status()).toBe(400);
});

const LOG = `${MEDIA}/logs/apache2-error.log`;
const logged = (what: string) => inPlayer('sh', '-c', `grep -F '${what}' ${LOG} 2>/dev/null || true`).split('\n').filter((l) => l.includes(NAME)).length;

for (const [what, path] of [['a save', `/api/playlist/${NAME}`], ['a create', '/api/playlists']]) {
  test(`${what} of a playlist that can't be written as JSON says that it failed`, async ({ request }) => {
    // Regression: af4338eec4.  1e999 is read as infinity, which JSON doesn't
    // have.  The answer had the playlist in it, so it was a 500 with nothing in
    // it, and nothing was logged.
    const before = logged('unable to encode');
    const r = await request.post(path, raw(`{"name": "${NAME}", "mainPlaylist": [{"type": "pause", "enabled": 1, "duration": 1e999}]}`));
    expect(readFile(FILE)).toBe(SEEDED);
    expect(r.status()).toBe(500);
    const text = await r.text();
    expect(text, 'an answer with nothing in it').not.toBe('');
    expect(JSON.parse(text)).toEqual({ Status: 'Error', Message: 'Could not write the playlist' });
    await expect.poll(() => logged('unable to encode'), { timeout: 5_000 }).toBeGreaterThan(before);
  });
}

test('a save that can\'t open the old file to lock it logs that', async ({ request }) => {
  // Regression: af4338eec4.  The save went on without a lock, and nothing said
  // so.  php-fpm is root here and can open any normal file, but not a socket.
  inPlayer('rm', FILE);
  inPlayer('python3', '-c', `import socket; socket.socket(socket.AF_UNIX).bind('${FILE}')`);
  const before = logged('unable to open');
  const r = await request.post(`/api/playlist/${NAME}`, { data: { name: NAME, version: 4, leadIn: [], mainPlaylist: [pause(9)], leadOut: [] } });
  expect(r.status()).toBe(200);
  expect(JSON.parse(readFile(FILE)).mainPlaylist).toEqual([pause(9)]);
  await expect.poll(() => logged('unable to open'), { timeout: 5_000 }).toBeGreaterThan(before);
});
