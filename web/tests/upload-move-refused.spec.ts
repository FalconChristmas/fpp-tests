import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { container, inPlayer } from './container';
import { MEDIA, exists, putFile, readFile } from './settings-file';

// An uploaded file that can't be put in its folder (MoveFile(), POST
// /api/file/move/<name>): here a folder of the file's own name is in the way.
// The answer says so, by the kind of file, and the upload is still in upload/,
// so moving it again once the way is clear works.  (Where files go when it
// works is upload-move-destinations.spec.ts.)
//
// Coverage, not a red check: no fix is behind it.

test.skip(!container, "puts files in the player's upload folder inside the run-web.sh container");

const UPLOAD = `${MEDIA}/upload`;
const P = 'fpp-tests-refused-';

async function move(request: APIRequestContext, name: string) {
  const r = await request.post(`/api/file/move/${encodeURIComponent(name)}`);
  const text = await r.text();
  expect(r.status(), text).toBe(200);
  return JSON.parse(text).status as string;
}

for (const [ext, dir, kind] of [
  ['fseq', 'sequences', 'sequence file'], ['fseq.gz', 'sequences', 'sequence file'], ['eseq', 'effects', 'effect file'],
  ['mp4', 'videos', 'video file'], ['png', 'images', 'image file'], ['mp3', 'music', 'music file'], ['sh', 'scripts', 'script file'],
] as const) {
  test(`a .${ext} that can't be put in ${dir}/ is said not to be, and is kept`, async ({ request }) => {
    const name = `${P}file.${ext}`;
    const dest = `${MEDIA}/${dir}/${name}`;
    try {
      inPlayer('sh', '-c', `rm -rf "${dest}" && mkdir "${dest}"`);
      putFile(`${UPLOAD}/${name}`, `fpp-tests ${ext}\n`);
      expect(await move(request, name)).toBe(`ERROR: Couldn't move ${kind}`);
      expect(readFile(`${UPLOAD}/${name}`)).toBe(`fpp-tests ${ext}\n`);
      expect(inPlayer('ls', '-A', dest), 'the upload went into the folder').toBe('');
      inPlayer('rmdir', dest);
      expect(await move(request, name)).toBe('OK');
      expect(exists(`${UPLOAD}/${name}`)).toBe(false);
      expect(exists(dest)).toBe(true);
    } finally {
      inPlayer('rm', '-rf', dest, `${UPLOAD}/${name}`);
    }
  });
}

test('a cape EEPROM image that can not be put in place leaves the upload', async ({ request }) => {
  const eeprom = `${MEDIA}/config/cape-eeprom.bin`, aside = `${eeprom}.fpp-tests`;
  const name = `${P}F16-eeprom.bin`;
  inPlayer('sh', '-c', `if [ -e ${eeprom} ]; then mv ${eeprom} ${aside}; fi; mkdir ${eeprom}`);
  try {
    putFile(`${UPLOAD}/${name}`, 'FPP02fpp-tests eeprom');
    expect(await move(request, name)).toBe("ERROR: Couldn't move eeprom file");
    expect(exists(`${UPLOAD}/${name}`)).toBe(true);
  } finally {
    inPlayer('sh', '-c', `rmdir ${eeprom}; if [ -e ${aside} ]; then mv ${aside} ${eeprom}; fi; rm -f "${UPLOAD}/${name}"`);
  }
});
