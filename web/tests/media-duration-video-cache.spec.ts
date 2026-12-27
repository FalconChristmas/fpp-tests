import { test, expect } from './fixtures';
import { container } from './container';
import { keepingFile } from './privacy-helpers';
import { MEDIA, putFile, readFile } from './settings-file';
import { inPlayer } from './container';

// A video's length is probed once and kept (config/media_durations.cache),
// until the file changes size.  Songs are media-duration-cache-corrupt.spec.ts's.

test.skip(!container, 'seeds a video and the cache inside the run-web.sh container');

const CACHE = `${MEDIA}/config/media_durations.cache`, VIDEO = 'fpp-tests-measured.mp4';

test('a video measured before keeps its length, one of another size is measured again, and a missing file has no details', async ({ request }) => {
  const length = async () => {
    const r = await request.get(`/api/media/${VIDEO}/duration`);
    return r.ok() ? (await r.json())[VIDEO]?.duration : r.status();
  };
  await keepingFile(CACHE, async () => {
    try {
      // Not a real video: a probe of it finds no length.
      putFile(`${MEDIA}/videos/${VIDEO}`, 'x'.repeat(100));
      putFile(CACHE, JSON.stringify({ [VIDEO]: { filesize: 100, duration: 83.5 } }));
      expect(await length()).toBe(83.5);
      expect(JSON.parse(readFile(CACHE))[VIDEO].duration).toBe(83.5);
      putFile(`${MEDIA}/videos/${VIDEO}`, 'x'.repeat(101));
      expect(await length()).not.toBe(83.5);
    } finally {
      inPlayer('rm', '-f', `${MEDIA}/videos/${VIDEO}`);
    }
    const gone = await request.get(`/api/media/${VIDEO}/meta`);
    expect(gone.ok()).toBe(true);
    expect(await gone.json()).toEqual({ [VIDEO]: [] });
  });
});
