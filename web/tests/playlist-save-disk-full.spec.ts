import { test, expect } from './fixtures';
import { container } from './container';
import { SecondPlayer } from './second-player';
import { MEDIA } from './settings-file';

// Saving a playlist when the media partition has no room for it: the save says
// that it failed, and the playlist that was there is still whole.  On a second
// player whose playlists folder is on a 64 KB filesystem, filled up to one
// 4 KB page, so the write itself runs out of space.
//
// Regression: 1ff60050d5.  The API emptied the playlist file and wrote the new
// version into it, so a cut-off piece of that was all that was left.  Adding an
// item answered 200 all the same.
//
// Regression: 4c60b87a26.  The answer said "Unable to open file for writing",
// whatever had gone wrong.

test.skip(!container, "starts a second player next to run-web.sh's");

const SMALL = '/small';
const NAME = 'fpp-tests-disk-full';
const FILE = `${MEDIA}/playlists/${NAME}.json`;

const pause = (note: string) => ({ type: 'pause', enabled: 1, playOnce: 0, duration: 5, note });
const plain = (items: number) => ({
  name: NAME, version: 4, desc: 'a playlist worth keeping', repeat: 0, loopCount: 0,
  leadIn: [], mainPlaylist: Array.from({ length: items }, (_, i) => pause(`item ${i}`)), leadOut: [],
});
const SEEDED = JSON.stringify(plain(20), null, 4);

const FAILED = '"Message":"Could not write the playlist"';

let peer: SecondPlayer;
test.beforeAll(() => {
  test.setTimeout(240_000);
  peer = new SecondPlayer('disk-full').start(180_000, {}, ['--tmpfs', `${SMALL}:rw,size=64k,mode=0777`]);
  peer.sh(`rm -rf ${MEDIA}/playlists && ln -s ${SMALL} ${MEDIA}/playlists`);
});
test.afterAll(() => {
  const verdict = peer.stop();
  expect.soft(verdict.ok, verdict.detail).toBe(true);
});
test.beforeEach(() => {
  peer.sh(`rm -f ${SMALL}/*`);
  peer.writeFile(FILE, SEEDED);
  peer.sh(`chmod 666 ${FILE}`);
});

const fill = () => peer.sh(`dd if=/dev/zero of=${SMALL}/filler bs=1k count=$(($(df -Pk ${SMALL} | awk 'NR==2 {print $4}') - 4))`);

// POSTs to its API from inside it: the answer's status and body.
const post = (path: string, body: object) => {
  peer.writeFile('/tmp/body.json', JSON.stringify(body));
  const out = peer.sh(`curl -s --max-time 30 -w '\\n%{http_code}' -H 'Content-Type: application/json' -d @/tmp/body.json 'http://127.0.0.1${path}'`);
  const cut = out.lastIndexOf('\n');
  return { status: Number(out.slice(cut + 1)), text: out.slice(0, cut) };
};

for (const full of [false, true]) {
  const when = full ? 'on a full disk' : 'with room for it';

  test(`creating a playlist that is there already ${when}`, () => {
    if (full) fill();
    const r = post('/api/playlists', plain(200));
    const after = peer.sh(`cat ${FILE}`);
    expect(r.status, `(answer: ${r.text.slice(0, 200)})`).toBe(full ? 500 : 200);
    if (full) {
      expect(after === SEEDED, `the old playlist is still there (it was ${SEEDED.length} bytes, now ${after.length})`).toBe(true);
      expect(r.text).toContain(FAILED);
    } else {
      expect(JSON.parse(after).mainPlaylist).toHaveLength(200);
    }
  });

  test(`saving a longer playlist ${when}`, () => {
    if (full) fill();
    const r = post(`/api/playlist/${NAME}`, plain(200));
    const after = peer.sh(`cat ${FILE}`);
    if (full) {
      expect(r.status, 'the save says that it failed').toBe(500);
      expect(after === SEEDED, `the old playlist is still there (it was ${SEEDED.length} bytes, now ${after.length})`).toBe(true);
      expect(r.text).toContain(FAILED);
    } else {
      expect(r.status).toBe(200);
      expect(JSON.parse(after).mainPlaylist).toHaveLength(200);
    }
  });

  test(`adding an item to a playlist ${when}`, () => {
    if (full) fill();
    const r = post(`/api/playlist/${NAME}/mainPlaylist/item`, pause('x'.repeat(12_000)));
    const after = peer.sh(`cat ${FILE}`);
    if (full) {
      expect.soft(r.status, `the request says that it failed (answer: ${r.text.slice(0, 200)})`).toBe(500);
      expect(after === SEEDED, `the old playlist is still there (it was ${SEEDED.length} bytes, now ${after.length})`).toBe(true);
      expect(r.text).toContain(FAILED);
      expect(peer.sh(`ls ${SMALL}`).trim().split('\n').sort(), 'nothing is left behind').toEqual(['filler', `${NAME}.json`]);
    } else {
      expect(r.status).toBe(200);
      expect(JSON.parse(after).mainPlaylist).toHaveLength(21);
    }
  });
}
