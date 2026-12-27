import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { MEDIA, keepingFile, php, writeFile } from './privacy-helpers';
import { exists, readFile } from './settings-file';

// Normalize when something goes wrong (www/common/audioNormalize.inc.php):
// a song that could not be measured, or that changed meanwhile, gets no gain;
// a gain list that cannot be written is left as it was; and a File Manager
// rename or delete still goes through.  The real measuring is
// filemanager-normalize-run.spec.ts's; here ffmpeg is a script.

test.skip(!container, 'runs PHP inside the run-web.sh container');

const P = 'fpp-tests-an', GAINS = `${MEDIA}/config/media_gain.json`, FF = `/tmp/${P}-ffmpeg`;
const SONG = `${MEDIA}/music/${P}.mp3`;
const SUMMARY = (tag: string) => `[${tag} @ 0x1] Summary:\n\n  Integrated loudness:\n    I:         -23.0 LUFS\n\n  True peak:\n    Peak:       -6.0 dBFS\n`;

const an = (code: string) => php(`require_once '/opt/fpp/www/common/audioNormalize.inc.php';
${code}`).trim().split('\n').pop()!;
const json = (code: string) => JSON.parse(an(`echo "\\n", json_encode(${code});`));

test.beforeEach(() => writeFile(SONG, 'abcd'));
test.afterEach(() => inPlayer('sh', '-c', `rm -rf ${MEDIA}/music/${P}* ${FF} ${GAINS}.tmp`));

test('a name that could leave the music folder, or is not one line, is not a song', () => {
  const names = ['a.mp3', ' dir/a.mp3 ', '', '..', 'dir/../a.mp3', 'dir//a.mp3', '/etc/passwd', 'a\\b.mp3', 'a\nb.mp3', 'a\u0000.mp3', 'x'.repeat(256)];
  writeFile(FF, JSON.stringify(names));
  expect(json(`array_map('AN_SafeName', json_decode(file_get_contents('${FF}'), true))`)).toEqual(['a.mp3', 'dir/a.mp3', ...Array(9).fill(null)]);
});

test('a program that hangs is stopped, and one that is not there is an error, not a wait', () => {
  const t = Date.now();
  expect(json("AN_Run(array('/bin/sleep', '60'), 1)")).toMatchObject([expect.any(Number), '', expect.stringContaining('timed out')]);
  expect(Date.now() - t).toBeLessThan(15_000);
  expect(json("AN_Run(array('/bin/sleep', '60'), 1)")[0]).not.toBe(0);
});

test('only the loudness block asked for is read, and none is not taken for silence', () => {
  writeFile(FF, SUMMARY('one') + SUMMARY('two').replace('-23.0', '-14.5'));
  const parse = (what: string) => json(`AN_ParseEbur128Summary(file_get_contents('${FF}'), '${what}')`);
  expect(parse('two').i).toBe(-14.5);
  expect(parse('one').i).toBe(-23);
  expect(parse('three')).toBeNull();
  writeFile(FF, '[one @ 0x1] Summary:\n  no numbers\n');
  expect(parse('one')).toBeNull();
});

test('a gain list that cannot be written is left whole, and the rename or delete still goes through', async ({ request }) => {
  await keepingFile(GAINS, async () => {
    const before = JSON.stringify({ [`${P}.mp3`]: { gainDb: -3, size: 4 }, [`${P}-stale.mp3`]: { gainDb: 5, size: 9 } });
    writeFile(GAINS, before);
    // A folder where the new list is written first: the write fails for root too.
    inPlayer('mkdir', '-p', `${GAINS}.tmp/x`);
    expect(json(`(function () { try { AN_SaveGains(array()); return 'saved'; } catch (Exception $e) { return $e->getMessage(); } })()`)).toMatch(/^could not write .*\/config\/media_gain\.json$/);
    expect(readFile(GAINS)).toBe(before);
    expect((await (await request.post(`/api/file/music/rename/${P}.mp3/${P}-new.mp3`)).json()).status).toBe('success');
    expect((await (await request.delete(`/api/file/music/${P}-new.mp3`)).json()).status).toBe('OK');
    expect(exists(`${MEDIA}/music/${P}-new.mp3`)).toBe(false);
    expect(readFile(GAINS)).toBe(before);
    writeFile(SONG, 'abcd');
    expect((await (await request.delete(`/api/file/music/${P}.mp3`)).json()).status).toBe('OK');
    expect(exists(SONG)).toBe(false);
    expect(readFile(GAINS)).toBe(before);

    // Writable again: a rename onto a name with an old entry takes the song's own gain there.
    inPlayer('rm', '-rf', `${GAINS}.tmp`);
    writeFile(SONG, 'abcd');
    expect((await (await request.post(`/api/file/music/rename/${P}.mp3/${P}-stale.mp3`)).json()).status).toBe('success');
    expect(JSON.parse(readFile(GAINS))).toEqual({ [`${P}-stale.mp3`]: { gainDb: -3, size: 4 } });
    // And a song that was never measured takes the old one's away with it.
    writeFile(`${MEDIA}/music/${P}-plain.mp3`, 'xy');
    inPlayer('rm', `${MEDIA}/music/${P}-stale.mp3`);
    expect((await (await request.post(`/api/file/music/rename/${P}-plain.mp3/${P}-stale.mp3`)).json()).status).toBe('success');
    expect(JSON.parse(readFile(GAINS))).toEqual({});
  });
});
