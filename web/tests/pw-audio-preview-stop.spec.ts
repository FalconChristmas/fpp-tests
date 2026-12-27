import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { exists, readFile, standInCommand } from './pw-helpers';

// The mixer's audition of an output, once the listener stops: the capture it
// started must not run on (it would for two minutes, on a player that may be
// in a show).  Starting them is pw-audio-preview.spec.ts's.

test.skip(!container, 'streams a preview with stand-in parec/ffmpeg inside the run-web.sh container');

const LOCK = '/home/fpp/media/tmp/pipewire-preview.pid', OUT = '/tmp/fpp-tests-preview.mp3';
test.beforeEach(() => {
  // Like the real one, it ends when nothing takes its sound any more.
  standInCommand('parec', 'while head -c 1600 /dev/zero; do sleep 0.1; done');
  standInCommand('ffmpeg', 'cat');
  inPlayer('sh', '-c', `mkdir -p "$(dirname ${LOCK})"; rm -f ${LOCK} ${OUT}`);
});
test.afterEach(() => {
  inPlayer('sh', '-c', `for g in $(cut -d' ' -f1 ${LOCK} 2>/dev/null); do kill -TERM -- -$g; done; pkill -x parec; ` +
    `rm -f ${LOCK} ${OUT} /usr/local/bin/parec /usr/local/bin/ffmpeg /tmp/fpp-tests-parec.log /tmp/fpp-tests-ffmpeg.log; true`);
});

const members = (group: number) => Number(inPlayer('sh', '-c', `cat /proc/[0-9]*/stat 2>/dev/null | awk '$5 == ${group}' | wc -l`));

test('the capture is stopped and its lock gone when the listener goes away', async () => {
  inPlayer('sh', '-c', `nohup curl -s -N 'http://localhost/api/pipewire/audio/preview?node=fpp_tests_c' -o ${OUT} > /dev/null 2>&1 & echo $! > ${OUT}.pid`);
  await expect.poll(() => readFile(LOCK).trim(), { timeout: 15_000 }).toMatch(/^\d+ fpp_tests_c$/);
  const group = parseInt(readFile(LOCK), 10);
  await expect.poll(() => exists(OUT) && Number(inPlayer('stat', '-c', '%s', OUT)), { timeout: 10_000 }).toBeGreaterThan(0);
  expect(members(group)).toBeGreaterThanOrEqual(3);
  inPlayer('sh', '-c', `kill $(cat ${OUT}.pid); rm ${OUT}.pid`);
  await expect.poll(() => members(group), { timeout: 15_000 }).toBe(0);
  await expect.poll(() => exists(LOCK)).toBe(false);
});
