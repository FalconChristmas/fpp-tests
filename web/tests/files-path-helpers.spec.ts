import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { php, writeFile } from './privacy-helpers';

// Helpers in files.php that decide which file a request means: the
// containment check for a copy or rename into a directory that does not exist
// yet, the lookup that finds an upload under the name the browser sent, and
// the extension-to-directory map.  Run in the player against a scratch
// directory.  FilesValidatePathOrFail() answers a refusal by setting the
// status and exiting, so each call runs on its own and reports from a shutdown
// function.

test.skip(!container, 'runs PHP inside the run-web.sh container');

const SCRATCH = '/tmp/fpp-tests-files-paths';
const BASE = `${SCRATCH}/base`;

function filesPhp(code: string): string {
  return php(`
chdir('/opt/fpp/www/api');
require_once '/opt/fpp/www/api/controllers/files.php';
${code}
`);
}

// What FilesValidatePathOrFail() made of one requested path: the status it
// set (null when none) and the path it returned (null when it exited).
function validate(requested: string, allowMissingParent: boolean): { code: number | null; path: string | null } {
  const out = filesPhp(`
$r = null;
register_shutdown_function(function () use (&$r) {
  $c = http_response_code();
  echo "\\n" . json_encode(array('code' => $c === false ? null : $c, 'path' => $r));
});
$r = FilesValidatePathOrFail('${BASE}', ${JSON.stringify(requested)}, ${allowMissingParent ? 'true' : 'false'});
`);
  return JSON.parse(out.trim().split('\n').pop()!);
}

test.beforeEach(() => {
  inPlayer('mkdir', '-p', `${BASE}/sub`, `${SCRATCH}/outside/inner`);
  inPlayer('ln', '-s', `${SCRATCH}/outside`, `${BASE}/elsewhere`);
});
test.afterEach(() => inPlayer('rm', '-rf', SCRATCH));

test('a copy into a new subdirectory stays inside the media directory', () => {
  expect(validate('new/deeper/x.fseq', true)).toEqual({ code: null, path: `${BASE}/new/deeper/x.fseq` });
  expect(validate('./sub/new/x.fseq', true)).toEqual({ code: null, path: `${BASE}/./sub/new/x.fseq` });
  // Only where the caller allows a missing parent.
  expect(validate('new/x.fseq', false)).toEqual({ code: 403, path: null });
});

test('a missing subdirectory under a link that leaves the media directory is refused', () => {
  // elsewhere/ is a link out of the base: the parent it names does not exist
  // yet, so the walk down the existing components is what has to catch it.
  expect(validate('elsewhere/new/x.fseq', true)).toEqual({ code: 403, path: null });
  expect(validate('elsewhere/inner/x.fseq', true)).toEqual({ code: 403, path: null });
  expect(inPlayer('ls', '-A', `${SCRATCH}/outside`).trim()).toBe('inner');
});

test('an upload is found under the name the browser sent, however it was encoded', () => {
  for (const name of ['café.mp3', 'my song.mp3', 'plain.fseq']) writeFile(`${SCRATCH}/${name}`, 'x');
  writeFile(`${BASE}/settings`, 'x');
  const out = JSON.parse(filesPhp(`
echo json_encode(array(
  'latin1' => findFile('${SCRATCH}', "caf\\xe9.mp3"),
  'encoded' => findFile('${SCRATCH}', 'my%20song.mp3'),
  'plain' => findFile('${SCRATCH}', 'plain.fseq'),
  'absent' => findFile('${SCRATCH}', 'absent.fseq'),
  'traversal' => findFile('${BASE}/sub', '..%2Fsettings'),
  'slash' => findFile('${SCRATCH}', 'base/settings'),
));
`).trim().split('\n').pop()!);
  expect(out).toEqual({
    latin1: 'café.mp3', encoded: 'my song.mp3', plain: 'plain.fseq', absent: 'absent.fseq',
    traversal: '..%2Fsettings', slash: false,
  });
});

test('a file name maps to the media directory its extension belongs in', () => {
  const out = JSON.parse(filesPhp(`
$names = array('song.ogg', 'song.FLAC', 'pic.jpeg', 'fx.eseq', 'run.sh', 'run.py', 'notes.txt');
$out = array();
foreach ($names as $n) { $out[$n] = substr(MapExtention($n), strlen($settings['mediaDirectory'])); }
echo json_encode($out);
`).trim().split('\n').pop()!);
  expect(out).toEqual({
    'song.ogg': '/music', 'song.FLAC': '/music', 'pic.jpeg': '/images', 'fx.eseq': '/effects',
    'run.sh': '/scripts', 'run.py': '/scripts', 'notes.txt': '',
  });
});

test('sequences, mp3s and videos map to their media directories too', () => {
  test.fail(true, 'MapExtention() asks GetDirSetting() for "sequence" and "video" (it knows "sequences" and "videos") and lists "p3" for "mp3", so all three map to no directory (FUTURE.md)');
  const out = JSON.parse(filesPhp(`
$out = array();
foreach (array('show.fseq', 'show.fseq.gz', 'song.mp3', 'clip.mp4') as $n) { $out[$n] = substr(MapExtention($n), strlen($settings['mediaDirectory'])); }
echo json_encode($out);
`).trim().split('\n').pop()!);
  expect(out).toEqual({ 'show.fseq': '/sequences', 'show.fseq.gz': '/sequences', 'song.mp3': '/music', 'clip.mp4': '/videos' });
});
