import { createHash } from 'crypto';
import { test, expect } from './fixtures';
import { container } from './container';
import { SecondPlayer } from './second-player';
import { execFileSync } from 'child_process';
import { MEDIA } from './settings-file';

// A song sent in chunks (PATCH /api/file/music, as xLights sends one) when the
// media partition has room for the chunks but not for the whole song beside
// them, which putting it together takes.  The last chunk is answered with an
// error, and sent again once there is room it finishes the song.  On a second
// player whose music folder is a 2 MB filesystem, so the write itself runs out
// of space.
//
// Coverage, not a red check: no fix is behind it.

test.skip(!container, "starts a second player next to run-web.sh's");

const SMALL = '/small';
const NAME = 'fpp-tests-full.mp3';
const CHUNK = 256 * 1024;
const DATA = Buffer.alloc(3 * CHUNK);
for (let i = 0; i < DATA.length; i++) DATA[i] = (i * 7 + Math.floor(i / CHUNK) * 13) & 0xff;
const OLD = Buffer.alloc(200 * 1024, 0x11);
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

let peer: SecondPlayer;
test.beforeAll(() => {
  test.setTimeout(240_000);
  peer = new SecondPlayer('upload-full').start(180_000, {}, ['--tmpfs', `${SMALL}:rw,size=2m,mode=0777`]);
  peer.sh(`rm -rf ${MEDIA}/music && ln -s ${SMALL} ${MEDIA}/music`);
  for (const i of [0, 1, 2]) put(`/tmp/chunk${i}`, DATA.subarray(i * CHUNK, (i + 1) * CHUNK));
});
test.afterAll(() => {
  const verdict = peer.stop();
  expect.soft(verdict.ok, verdict.detail).toBe(true);
});
test.beforeEach(() => { peer.sh(`rm -rf ${SMALL}/*`); });

function put(path: string, b: Buffer) {
  execFileSync('docker', ['exec', '-i', peer.name, 'sh', '-c', `cat > '${path}'`], { input: b });
}
const names = () => peer.sh(`ls -A ${SMALL}`).split('\n').filter((f) => f && f !== 'filler').sort();
const shaThere = () => peer.sh(`sha256sum ${SMALL}/${NAME} 2>/dev/null | cut -d' ' -f1`).trim();
const chunk = (i: number) => {
  const out = peer.sh(`curl -s --max-time 30 -w '\\n%{http_code}' -X PATCH -H 'Content-Type: application/offset+octet-stream' ` +
    `-H 'Upload-Name: ${NAME}' -H 'Upload-Offset: ${i * CHUNK}' -H 'Upload-Length: ${DATA.length}' ` +
    `--data-binary @/tmp/chunk${i} 'http://127.0.0.1/api/file/music?patch=fpp-tests'`);
  const cut = out.lastIndexOf('\n');
  // This player shows PHP's warning about the write ahead of the answer.
  return { status: Number(out.slice(cut + 1)), text: out.slice(Math.max(0, out.lastIndexOf('{"status"', cut)), cut) };
};
// Leaves room for the chunks and half of the song.
const fill = (used: number) => peer.sh(`dd if=/dev/zero of=${SMALL}/filler bs=1k count=${2048 - (used + DATA.length * 1.5) / 1024} 2>/dev/null`);
const sendAll = () => {
  for (const i of [0, 1]) {
    const r = chunk(i);
    if (r.status !== 200) throw new Error(`chunk ${i}: ${r.status} ${r.text}`);
  }
  return chunk(2);
};

test('a song there is no room to put together is an error, and its last chunk sent again finishes it', () => {
  fill(0);
  const r = sendAll();
  expect(r.status, r.text).toBe(500);
  expect(JSON.parse(r.text)).toMatchObject({ status: 'failed', error: 'Could not write file (disk full?)' });
  peer.sh(`rm ${SMALL}/filler`);
  expect(chunk(2).status).toBe(200);
  expect(shaThere()).toBe(sha(DATA));
  expect(names()).toEqual([NAME]);
});

test('a chunk there is no room for is an error, leaves no part of itself, and is taken once there is', () => {
  peer.sh(`dd if=/dev/zero of=${SMALL}/filler bs=1k count=${2048 - 1.5 * CHUNK / 1024} 2>/dev/null`);
  expect(chunk(0).status).toBe(200);
  const r = chunk(1);
  expect(r.status, r.text).toBe(500);
  expect(JSON.parse(r.text)).toMatchObject({ status: 'failed', error: 'Could not store upload chunk' });
  expect(names()).toEqual([`${NAME}.patch.0`]);
  peer.sh(`rm ${SMALL}/filler`);
  expect(chunk(1).status).toBe(200);
  expect(chunk(2).status).toBe(200);
  expect(shaThere()).toBe(sha(DATA));
});

test('a new version there is no room to put together leaves the song that was there', () => {
  test.fail(true, 'the song is emptied before the new one is put together in it');
  put(`${SMALL}/${NAME}`, OLD);
  peer.sh(`chmod 666 ${SMALL}/${NAME}`);
  // The old song's own space is not enough for the rest of the new one.
  fill(0);
  peer.sh(`truncate -s -${OLD.length} ${SMALL}/filler`);
  const r = sendAll();
  if (r.status !== 500) throw new Error(`it was put together, so this proves nothing: ${r.status} ${r.text}`);
  expect(shaThere(), `the old song is gone; ${peer.sh(`stat -c %s ${SMALL}/${NAME}`).trim()} bytes are there`).toBe(sha(OLD));
});

test('half a song is not left where songs are', () => {
  test.fail(true, 'what was written before the disk filled up stays under the song\'s name');
  fill(0);
  const r = sendAll();
  if (r.status !== 500) throw new Error(`it was put together, so this proves nothing: ${r.status} ${r.text}`);
  expect(names()).not.toContain(NAME);
});
