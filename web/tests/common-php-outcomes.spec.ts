import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { CONFIG, sh, writeFile } from './plugin-backfill';
import { php } from './privacy-helpers';
import { putFile } from './settings-file';
import { FakeGitHub, clearReleaseCaches } from './standin-http';

// What www/common.php's shared helpers answer in cases an ordinary player
// does not meet: other disks, damaged caches, odd names and addresses.

test.skip(!container, 'needs the player run-web.sh serves (FPP_TESTS_WEB_CONTAINER)');

const COMMITS = '/api/fpp_commits';
const LATEST = '/repos/FalconChristmas/fpp/releases/latest';

// lsblk and findmnt answering for made-up disks, and the real tool for others.
function disks(tool: 'lsblk' | 'findmnt', answers: [string, string][]) {
  const path = `/usr/local/bin/${tool}`;
  writeFile(path, `#!/bin/sh\n# fpp-tests-disks\ncase "$*" in\n${answers.map(([args, out]) =>
    `  '${args}') printf '%s\\n' '${out.replace(/\n/g, "' '")}'; exit 0 ;;`).join('\n')}\nesac\nexec /usr/bin/${tool} "$@"\n`);
  inPlayer('chmod', '755', path);
}
const noDisks = () => sh('for t in lsblk findmnt; do grep -q fpp-tests-disks /usr/local/bin/$t 2>/dev/null && rm -f /usr/local/bin/$t; done; true');

test('FPP can be flashed to a SATA, plain or second eMMC disk, but not to the one it booted from', () => {
  try {
    disks('findmnt', [['-no SOURCE /', '/dev/mmcblk0p2']]);
    disks('lsblk', [
      ['-no PKNAME /dev/mmcblk0p2', 'mmcblk0'],
      ['-dno NAME', 'mmcblk0\nmmcblk8\nmmcblk8boot0\nmmcblk8rpmb\nsdx\nsdy\nzram0\nloop0'],
      ['-dno TRAN /dev/sdx', 'sata'], ['-dno MODEL /dev/sdx', 'fpp-tests-ssd'], ['-dno SIZE /dev/sdx', '119.2G'],
      ['-dno TRAN /dev/sdy', ''], ['-dno MODEL /dev/sdy', ''], ['-dno SIZE /dev/sdy', '10G'],
      ['-dno TRAN /dev/mmcblk8', ''], ['-dno MODEL /dev/mmcblk8', ''], ['-dno SIZE /dev/mmcblk8', '3.6G'],
    ]);
    const got = JSON.parse(php('echo json_encode(GetFlashTargetDevices());')).map((d: any) => [d.name, d.desc]);
    expect(got).toEqual([['mmcblk8', 'eMMC (3.6G)'], ['sdx', 'SATA - fpp-tests-ssd (119.2G)'], ['sdy', 'Disk (10G)']]);
  } finally {
    noDisks();
  }
});

test('the drives offered for backups leave out the ones that are mounted', async ({ request }) => {
  // sdz1 is mounted by lsblk's word; sdz2 only by findmnt's.
  const names = ['sdz1', 'sdz2', 'sdz3', 'nvme8n1p1'];
  const here = names.map((n) => `/dev/${n}`).join(' ');
  try {
    sh(`touch ${here}`);
    disks('findmnt', names.map((n) => [`-n -o TARGET -- /dev/${n}`, n === 'sdz2' ? '/mnt/fpp-tests' : '']));
    disks('lsblk', [
      ...names.map((n): [string, string] => [`-bno SIZE /dev/${n}`, '32212254720']),
      ...names.map((n): [string, string] => [`-nro MOUNTPOINTS /dev/${n}`, n === 'sdz1' ? '/home/fpp/media' : '']),
      ['-dno MODEL /dev/nvme8n1', 'fpp-tests-nvme'], ['-dno VENDOR /dev/nvme8n1', 'fpp-tests'],
      ['-dno MODEL /dev/sdz', 'fpp-tests-stick'], ['-dno VENDOR /dev/sdz', ''],
    ]);
    const r = await request.get('/api/backups/devices');
    expect((await r.json()).filter((d: any) => names.includes(d.name))).toEqual([
      { name: 'nvme8n1p1', size: 30, model: 'fpp-tests-nvme', vendor: 'fpp-tests' },
      { name: 'sdz3', size: 30, model: 'fpp-tests-stick', vendor: '' },
    ]);
  } finally {
    sh(`rm -f ${here}`);
    noDisks();
  }
});
