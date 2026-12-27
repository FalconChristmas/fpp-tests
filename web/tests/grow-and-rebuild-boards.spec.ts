import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { writeFile } from './privacy-helpers';

// Settings > Storage > Grow Filesystem (growsd.php) on the boards
// scripts-sudo-and-growsd.spec.ts leaves out.  The commands that would
// change a partition are stand-ins put in place first, which only record
// that they ran.

test.skip(!container, 'runs scripts inside the run-web.sh container');

const LOG = '/tmp/fpp-tests-grow.log';
const PLATFORM = '/etc/fpp/platform';
const RASPI = '/usr/bin/raspi-config';
const GROW = '/opt/fpp/SD/BBB-grow_partition.sh';
const sh = (s: string) => inPlayer('sh', '-c', s);
const calls = () => sh(`cat ${LOG} 2>/dev/null || true`).split('\n').filter((l) => l);

test.beforeEach(() => {
  sh(`set -e; rm -f ${LOG}; mkdir -p /etc/fpp; [ ! -e ${PLATFORM} ] || cp ${PLATFORM} ${PLATFORM}.fpp-tests
    [ ! -e ${RASPI} ] || mv ${RASPI} ${RASPI}.fpp-tests; mv ${GROW} ${GROW}.fpp-tests`);
  writeFile(RASPI, `#!/bin/sh\necho "raspi-config $*" >> ${LOG}\necho "resizing"\n`);
  writeFile(GROW, `#!/bin/sh\necho "BBB-grow_partition.sh" >> ${LOG}\necho "resizing"\n`);
  sh(`chmod 755 ${RASPI} ${GROW}`);
});
test.afterEach(() => {
  sh(`for f in ${PLATFORM} ${RASPI} ${GROW}; do rm -f $f; [ ! -e $f.fpp-tests ] || mv $f.fpp-tests $f; done; rm -f ${LOG}`);
});

async function grow(request: any, platform: string) {
  writeFile(PLATFORM, `${platform}\n`);
  sh(`rm -f ${LOG}`);
  const r = await request.post('/growsd.php?wrapped=1');
  return { status: r.status(), body: await r.text(), ran: calls() };
}

test('Grow Filesystem expands the card of a Raspberry Pi, and of a BeagleBone with an older image', async ({ request }) => {
  const pi = await grow(request, 'Raspberry Pi');
  expect(pi.ran).toEqual(['raspi-config --expand-rootfs']);
  expect(pi.body, 'the window shows what it did').toContain('resizing');
  // No bb-growpart, which newer images have.
  expect(sh('ls /usr/bin/bb-growpart 2>/dev/null || true')).toBe('');
  const bbb = await grow(request, 'BeagleBone Black');
  expect(bbb.ran).toEqual(['BBB-grow_partition.sh']);
  expect(bbb.body).toContain('resizing');
});

test('Grow Filesystem on a PocketBeagle 2 runs something, or says it cannot', async ({ request }) => {
  test.fail(true, 'growsd.php has no command for the platform "BeagleBone 64" and dies in system("") (FUTURE.md)');
  // The control is the test above: the same request on the other boards.
  const pb2 = await grow(request, 'BeagleBone 64');
  expect(pb2.status, pb2.body).toBe(200);
  expect(pb2.body).not.toMatch(/^Command: *$/m);
});
