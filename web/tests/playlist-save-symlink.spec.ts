import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { MEDIA, putFile, readFile } from './settings-file';

// A playlist that is a symbolic link to a file kept elsewhere stays one when it
// is saved or gets an item, and the file it points to has the new version.
//
// Regression: 57e884c03.  A save renames a new file into place, which replaced the
// link and left the file behind it as it was.

test.skip(!container, 'puts a link into the run-web.sh container');

const NAME = 'fpp-tests-linked';
const LINK = `${MEDIA}/playlists/${NAME}.json`;
const TARGET = `${MEDIA}/upload/${NAME}-target.json`;
const pause = (duration: number) => ({ type: 'pause', enabled: 1, playOnce: 0, duration });
const playlist = (desc: string) => ({
  name: NAME, version: 4, desc, repeat: 0, loopCount: 0, leadIn: [], mainPlaylist: [pause(5)], leadOut: [],
});
const kind = (path: string) => inPlayer('stat', '-c', '%F', path).trim();

const clean = () => inPlayer('rm', '-f', LINK, TARGET);
test.beforeEach(() => {
  clean();
  putFile(TARGET, JSON.stringify(playlist('old')));
  inPlayer('sh', '-c', `chmod 666 ${TARGET} && ln -s ${TARGET} ${LINK}`);
});
test.afterEach(clean);

test('a save goes to the file the link points to', async ({ request }) => {
  const r = await request.post(`/api/playlist/${NAME}`, { data: playlist('new') });
  expect(r.status()).toBe(200);
  expect(kind(LINK)).toBe('symbolic link');
  expect(JSON.parse(readFile(TARGET)).desc).toBe('new');
});

test('an added item goes to the file the link points to', async ({ request }) => {
  const r = await request.post(`/api/playlist/${NAME}/mainPlaylist/item`, { data: pause(7) });
  expect(r.status()).toBe(200);
  expect(kind(LINK)).toBe('symbolic link');
  expect(JSON.parse(readFile(TARGET)).mainPlaylist).toHaveLength(2);
});
