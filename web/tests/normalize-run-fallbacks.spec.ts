import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { MEDIA, keepingFile, writeFile } from './privacy-helpers';
import { readFile } from './settings-file';

// What run_normalize.php tells the user when a run does not go to plan: an
// ffmpeg without the speaker filters, songs that measure nothing or change
// while they are measured, and a gain list that cannot be written.  ffmpeg
// here is a script; the real one is in filemanager-normalize-run.spec.ts.

test.skip(!container, 'stands in for ffmpeg inside the run-web.sh container');

const P = 'fpp-tests-nfb', FF = '/usr/bin/ffmpeg';
// The names run_normalize.php uses, not the /tmp copy privacy-helpers does.
const SONG = (n: string) => `${MEDIA}/music/${P}-${n}.mp3`;
const GAINS = `${MEDIA}/config/media_gain.json`;

test.beforeEach(() => {
  inPlayer('sh', '-c', `[ ! -e ${FF} ] || mv ${FF} ${FF}.fpp-tests`);
  writeFile(FF, `#!/bin/sh
case "$*" in
  *-filters*) echo " ... ebur128 A->N EBU R128 scanner."; exit 0;;
  *nothing.mp3*) exit 0;;
  *growing.mp3*) echo more >> ${SONG('growing')};;
esac
printf '[Parsed_ebur128_0 @ 0x1] Summary:\\n\\n  Integrated loudness:\\n    I:         -23.0 LUFS\\n\\n  True peak:\\n    Peak:       -9.0 dBFS\\n' >&2
`);
  inPlayer('chmod', '755', FF);
  for (const n of ['good', 'nothing', 'growing']) writeFile(SONG(n), 'abcd');
});
test.afterEach(() => inPlayer('sh', '-c', `rm -rf ${FF} ${MEDIA}/music/${P}-* ${GAINS}.tmp; [ ! -e ${FF}.fpp-tests ] || mv ${FF}.fpp-tests ${FF}`));

test('each song that cannot be measured is named with why, and the others still get their gain', async ({ request }) => {
  await keepingFile(GAINS, async () => {
    writeFile(GAINS, '{}');
    const run = async (data: object) => (await request.post('/run_normalize.php', { data })).text();
    const files = ['good', 'nothing', 'growing'].map((n) => `${P}-${n}.mp3`);
    const out = await run({ files, target: -18, match: 'speakers' });
    expect(out).toContain("This ffmpeg can't measure the speaker level -- matching by LUFS instead.");
    expect(out).toContain('matched by LUFS, -18.0 LUFS');
    expect(out).toMatch(new RegExp(`${P}-nothing.mp3\\n\\s+FAILED: measuring failed \\(no loudness data\\)`));
    expect(out).toMatch(new RegExp(`${P}-growing.mp3\\n.*\\n\\s+FAILED: the file changed while it was being measured`));
    expect(out).toContain('1 done, 2 failed');
    const saved = JSON.parse(readFile(GAINS));
    expect(Object.keys(saved)).toEqual([`${P}-good.mp3`]);
    expect(saved[`${P}-good.mp3`]).toMatchObject({ gainDb: 5, lufs: -23, match: 'lufs' });

    // The new list is written beside the old one first: a folder there stops it.
    inPlayer('mkdir', '-p', `${GAINS}.tmp/x`);
    const refused = await run({ files: [files[0]], action: 'remove' });
    expect(refused).toContain('FAILED: could not write');
    expect(refused).not.toContain('normalization removed');
    expect(JSON.parse(readFile(GAINS))).toEqual(saved);
    inPlayer('rm', '-rf', `${GAINS}.tmp`);
    expect(await run({ files: [files[0]], action: 'remove' })).toContain('normalization removed (plays as recorded)');
    expect(JSON.parse(readFile(GAINS))).toEqual({});
  });
});
