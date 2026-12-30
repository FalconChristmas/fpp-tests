import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { php, writeFile } from './privacy-helpers';

// The JSON backup blob store in common.php: large config sub-trees are written
// once to backups/blobs/<sha256>.json and the backup keeps a reference to
// them.  Restoring or downloading such a backup puts every blob back first, and
// a backup that cannot be made whole must be refused rather than restored with
// a placeholder written over a live config file.  The helpers run in the player
// against a scratch blob directory, so no real backup is touched.

test.skip(!container, 'runs PHP inside the run-web.sh container');

const SCRATCH = '/tmp/fpp-tests-backup-blobs';
const BLOBS = `${SCRATCH}/blobs`;

function blobPhp(code: string): any {
  const out = php(`
// A display map's worth of data: more than 256 entries and over 256KB encoded.
function bigFile($tag) {
  $rows = array();
  for ($i = 0; $i < 300; $i++) { $rows[] = $tag . str_repeat('x', 1000) . $i; }
  return $rows;
}
${code}
`);
  return JSON.parse(out.trim().split('\n').pop()!);
}

test.beforeEach(() => inPlayer('mkdir', '-p', SCRATCH));
test.afterEach(() => inPlayer('rm', '-rf', SCRATCH));

test('a large config file is stored once and put back byte for byte', () => {
  const out = blobPhp(`
$backup = array(
  'channelOutputs' => array('co-pixelStrings.json' => bigFile('a'), 'small.json' => array('x' => 1)),
  'misc' => array('configs' => array(array('virtualdisplaymap' => bigFile('b')))),
  'settings' => array('HostName' => 'fpp'),
);
$plain = json_encode($backup);
$written = array();
$stored = ExtractBackupBlobs($backup, '${BLOBS}', $written);
$again = array();
ExtractBackupBlobs($backup, '${BLOBS}', $again);
$encoded = json_encode($stored);
$err = '';
$whole = InlineBackupBlobs($encoded, '${BLOBS}', $err);
$ref = $stored['channelOutputs']['co-pixelStrings.json'];
echo json_encode(array(
  'written' => count($written),
  'sameHashes' => array_values($written) == array_values($again),
  'files' => count(glob('${BLOBS}/*.json')),
  'small' => $stored['channelOutputs']['small.json'],
  'settings' => $stored['settings'],
  'ref' => array(IsBackupBlobRef($ref), $ref['__fppBlob']['bytes'] === strlen(json_encode($backup['channelOutputs']['co-pixelStrings.json']))),
  'refsInJson' => array_values(BackupBlobRefsInJson($encoded)) == array_values($written),
  'shrunk' => strlen($encoded) < 10000,
  'identical' => $whole === $plain,
  'err' => $err,
));
`);
  expect(out).toEqual({
    written: 2, sameHashes: true, files: 2,
    small: { x: 1 }, settings: { HostName: 'fpp' },
    ref: [true, true], refsInJson: true, shrunk: true, identical: true, err: '',
  });
});

test('only a single well-formed __fppBlob key is taken for a reference', () => {
  const hash = 'a'.repeat(64);
  const out = blobPhp(`
$h = '${hash}';
echo json_encode(array(
  'ref' => IsBackupBlobRef(array('__fppBlob' => array('sha256' => $h, 'bytes' => 1))),
  'extraKey' => IsBackupBlobRef(array('__fppBlob' => array('sha256' => $h), 'other' => 1)),
  'shortHash' => IsBackupBlobRef(array('__fppBlob' => array('sha256' => 'abc'))),
  'upperHash' => IsBackupBlobRef(array('__fppBlob' => array('sha256' => strtoupper($h)))),
  'numberHash' => IsBackupBlobRef(array('__fppBlob' => array('sha256' => 5))),
  'noHash' => IsBackupBlobRef(array('__fppBlob' => array('bytes' => 1))),
  'string' => IsBackupBlobRef('__fppBlob'),
));
`);
  expect(out).toEqual({ ref: true, extraKey: false, shortHash: false, upperHash: false, numberHash: false, noHash: false, string: false });
});

test('a blob store that cannot be written leaves the data inline, not a dangling reference', () => {
  // A file where the blob directory should be: mkdir fails.  /proc: the
  // directory is there but nothing can be created in it, so the write fails.
  inPlayer('touch', `${SCRATCH}/not-a-dir`);
  const out = blobPhp(`
$backup = array('area' => array('big.json' => bigFile('c')));
$noDir = array();
$a = ExtractBackupBlobs($backup, '${SCRATCH}/not-a-dir/blobs', $noDir);
$noWrite = array();
$b = ExtractBackupBlobs($backup, '/proc', $noWrite);
echo json_encode(array(
  'noDirInline' => $a === $backup, 'noDirRefs' => count($noDir),
  'noWriteInline' => $b === $backup, 'noWriteRefs' => count($noWrite),
));
`);
  expect(out).toEqual({ noDirInline: true, noDirRefs: 0, noWriteInline: true, noWriteRefs: 0 });
});

test('a backup with a missing or damaged blob is refused, and says why', () => {
  const missing = 'b'.repeat(64);
  const damaged = 'c'.repeat(64);
  inPlayer('mkdir', '-p', BLOBS);
  writeFile(`${BLOBS}/${damaged}.json`, '["not what was hashed"]');
  const out = blobPhp(`
$ref = function ($h) { return '{"f":{"__fppBlob":{"sha256":"' . $h . '","bytes":20,"note":"n"}}}'; };
$e1 = $e2 = $e3 = '';
$missing = InlineBackupBlobs($ref('${missing}'), '${BLOBS}', $e1);
// No directory of its own: only the JsonBackups store is looked in.
$noDir = InlineBackupBlobs($ref('${missing}'), '', $e2);
$damaged = InlineBackupBlobs($ref('${damaged}'), '${BLOBS}', $e3);
$plain = InlineBackupBlobs('{"settings":{"__fppBlobby":1}}', '${BLOBS}');
echo json_encode(array($missing, $e1, $noDir, $e2, $damaged, $e3, $plain));
`);
  const [missingOut, e1, noDirOut, e2, damagedOut, e3, plain] = out;
  expect(missingOut).toBe(false);
  expect(e1).toContain(`blob ${missing} is missing`);
  expect(e1).toContain('download it through the FPP web UI instead');
  expect(noDirOut).toBe(false);
  expect(e2).toContain(`blob ${missing} is missing`);
  expect(damagedOut).toBe(false);
  expect(e3).toContain(`blob ${damaged} in ${BLOBS} is damaged`);
  expect(plain).toBe('{"settings":{"__fppBlobby":1}}');
});

test('a blob found only in the JsonBackups store still makes the backup whole', () => {
  // A backup copied to a USB drive's backups directory, its blobs left in the
  // player's own store.  The hash is of this test's own data, so the file
  // cannot be one the player already had.
  const out = blobPhp(`
$data = json_encode(array('fpp-tests' => '${SCRATCH}', 'n' => 42));
$hash = hash('sha256', $data);
$store = GetBackupBlobDir(GetDirSetting('JsonBackups'));
$madeStore = !is_dir($store);
if ($madeStore) { mkdir($store, 0775, true); }
file_put_contents("$store/$hash.json", $data);
$err = '';
$whole = InlineBackupBlobs('{"f":{"__fppBlob":{"sha256":"' . $hash . '","bytes":1}}}', '${BLOBS}', $err);
unlink("$store/$hash.json");
if ($madeStore) { rmdir($store); @rmdir(dirname($store)); }
echo json_encode(array('whole' => $whole, 'err' => $err));
`);
  expect(out).toEqual({ whole: `{"f":{"fpp-tests":"${SCRATCH.replace(/\//g, '\\/')}","n":42}}`, err: '' });
});

test('a scan that cannot finish refuses the backup instead of passing it on', () => {
  const out = blobPhp(`
ini_set('pcre.jit', '0');
ini_set('pcre.backtrack_limit', '1');
$err = '';
$r = InlineBackupBlobs('{"f":{"__fppBlob":{"sha256":"${'d'.repeat(64)}","bytes":1}}}', '${BLOBS}', $err);
echo json_encode(array($r, $err));
`);
  expect(out).toEqual([false, 'failed to scan the backup for blob references']);
});

test('pruning removes only blobs no remaining backup refers to', () => {
  const keep = 'e'.repeat(64);
  const drop = 'f'.repeat(64);
  inPlayer('mkdir', '-p', `${SCRATCH}/none`, BLOBS);
  for (const name of [`${keep}.json`, `${drop}.json`, 'README.txt', `${drop}.json.tmp.1.ab`]) writeFile(`${BLOBS}/${name}`, '{}');
  const out = blobPhp(`
echo json_encode(array(
  'noStore' => CollectUnreferencedBackupBlobs('${SCRATCH}/none', array()),
  'removed' => CollectUnreferencedBackupBlobs('${SCRATCH}', array('${keep}' => '${keep}')),
  'left' => array_values(array_diff(scandir('${BLOBS}'), array('.', '..'))),
));
`);
  expect(out).toEqual({ noStore: 0, removed: 1, left: [`${drop}.json.tmp.1.ab`, 'README.txt', `${keep}.json`].sort() });
});

test('pruning removes no blob while a backup cannot be read or is still being written', () => {
  // Regression: 5c7654573.
  const used = 'e'.repeat(64);
  const drop = 'f'.repeat(64);
  const out = blobPhp(`
$ref = '{"f":{"__fppBlob":{"sha256":"${used}","bytes":1}}}';
$left = function ($content, $age) use ($ref) {
  @mkdir('${BLOBS}', 0775, true);
  foreach (array('${used}', '${drop}') as $h) { file_put_contents("${BLOBS}/$h.json", '1'); }
  file_put_contents('${SCRATCH}/whole.json', $ref);
  file_put_contents('${SCRATCH}/other.json', $content);
  touch('${SCRATCH}/other.json', time() - $age);
  $n = CollectUnreferencedBackupBlobs('${SCRATCH}');
  return array($n, file_exists('${BLOBS}/${used}.json'));
};
echo json_encode(array(
  'whole' => $left('{}', 0), 'placeholder' => $left('', 0), 'cutShort' => $left(substr($ref, 0, 20), 0), 'longDead' => $left('', 3600),
));
`);
  // One that has been empty for an hour is a dead one: it does not stop pruning for good.
  expect(out).toEqual({ whole: [1, true], placeholder: [0, true], cutShort: [0, true], longDead: [1, true] });
});
