import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { php } from './privacy-helpers';

// The evidence the media-folder banners carry (www/common/mediaDiagnose.inc.php),
// so a screenshot from a player nobody can reach names the problem: a folder
// spelled nearly right, one that is empty, a drive with most of itself in no
// partition, and a mount point with a space in its name.  When the banners
// show is media-dir-banners.spec.ts's.

test.skip(!container, 'runs PHP inside the run-web.sh container');

const DIR = '/tmp/fpp-tests-mdd';
const diagnose = (code: string) => JSON.parse(php(`require_once '/opt/fpp/www/common/mediaDiagnose.inc.php';
echo "\\n", json_encode(${code});`).trim().split('\n').pop()!);
const sh = (script: string) => inPlayer('sh', '-c', script);

test.beforeEach(() => sh(`rm -rf ${DIR} && mkdir -p ${DIR}/bin`));
test.afterEach(() => sh(`rm -rf ${DIR}`));

test('a folder that is not there is answered with what is: a near match, nothing, or the first dozen', () => {
  const holds = (name: string) => diagnose(`MediaDiagnoseFolderContents('${DIR}/f', '${name}')`) as string;
  sh(`mkdir -p ${DIR}/f`);
  expect(holds('media')).toMatch(new RegExp(`^${DIR}/f \\(root:root .*\\) is empty$`));
  sh(`cd ${DIR}/f && mkdir Media mdia 'media ' other`);
  // Case, a letter missing, and a space at the end nobody can see.
  expect(holds('media')).toContain(`${DIR}/f has a near match: `);
  for (const n of ['"Media"', '"mdia"', '"media "']) expect(holds('media')).toContain(n);
  expect(holds('media')).not.toContain('other');
  sh(`cd ${DIR}/f && rm -rf * && touch $(seq -f file%02g 15)`);
  expect(holds('zzzzzzzz')).toMatch(/contains file01, .*file12 and 3 more$/);
  expect(holds('zzzzzzzz')).not.toContain('file13');
  expect(diagnose(`MediaDiagnoseFolderContents('${DIR}/none', 'media')`)).toBe(`the web server cannot list ${DIR}/none`);
});

test('a drive with room in no partition says so, and a full one does not', () => {
  const drive = (sizes: string) => {
    sh(`printf '%s\\n' '#!/bin/sh' 'case "$*" in *PKNAME*) echo mmcblk0;; *) printf "${sizes}";; esac' > ${DIR}/bin/lsblk && chmod 755 ${DIR}/bin/lsblk`);
    return diagnose(`(function () { putenv('PATH=${DIR}/bin:' . getenv('PATH')); return MediaDiagnoseUnpartitioned('/dev/mmcblk0p2'); })()`);
  };
  expect(drive('mmcblk0 32000000000 disk\\nmmcblk0p1 500000000 part\\nmmcblk0p2 3500000000 part\\n'))
    .toBe('/dev/mmcblk0p2 is on /dev/mmcblk0, a 32.0 GB disk with 28.0 GB not in any partition');
  expect(drive('mmcblk0 32000000000 disk\\n\\nmmcblk0p2 31990000000 part\\n')).toBe('/dev/mmcblk0p2 is on /dev/mmcblk0, a 32.0 GB disk');
  expect(drive('')).toBe('');
});

test('a mount point with a space, and a drive by its kind, are read as the user knows them', () => {
  sh(`printf '/dev/sda1 /mnt/my\\\\040show ext4 rw 0 0\\n' > ${DIR}/mounts`);
  expect(diagnose(`MediaDiagnoseUnescapeMount('/mnt/my\\\\040show')`)).toBe('/mnt/my show');
  expect(diagnose(`MediaDiagnoseMountLine('/mnt/my show/media', MediaDiagnoseMountTable('${DIR}/mounts'))`)).toBe('/mnt/my show/media is on /dev/sda1 mounted at /mnt/my show (ext4)');
  expect(diagnose(`array_map('MediaDriveName', array('/dev/sda1', '/dev/nvme0n1p1', '/dev/mapper/x'))`)).toEqual(['USB drive', 'NVMe drive', 'drive']);
});
