import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { php, writeFile } from './privacy-helpers';

// The settings-file helpers in common.php as a plugin's config file
// (config/plugin.<name>) meets them, and the atomic write the JSON config
// writers use.  A plugin's settings are read and written by the same code as
// the player's own, but under no setting's value rules; what must hold is that
// a value comes back as it went in and a JSON value is not mangled by a later
// save or delete.  configDirectory points at a scratch directory, so no real
// plugin's file is touched.

test.skip(!container, 'runs PHP inside the run-web.sh container');

const CONFIG = '/tmp/fpp-tests-plugin-settings';
const PLUGIN = 'fpp-tests-settings';
const FILE = `${CONFIG}/plugin.${PLUGIN}`;

function settingsPhp(code: string): any {
  const out = php(`
$settings['configDirectory'] = '${CONFIG}';
${code}
`);
  return JSON.parse(out.trim().split('\n').pop()!);
}

test.beforeEach(() => inPlayer('mkdir', '-p', CONFIG));
test.afterEach(() => inPlayer('rm', '-rf', CONFIG));

test('a plugin setting is saved, read back and deleted without touching its JSON neighbour', () => {
  const out = settingsPhp(`
$p = '${PLUGIN}';
$w = array(
  WriteSettingToFile('enabled', '1', $p),
  WriteSettingToFile('layout', '{"rows":[1,2],"name":"a \\\\"b\\\\""}', $p),
  // Not the player's HostName: a plugin's values are under no setting's rule.
  WriteSettingToFile('HostName', 'not a host name!', $p),
  WriteSettingToFile('trailing', "kept\\n", $p),
  WriteSettingToFile('broken', "two\\nlines", $p),
);
$afterWrite = file_get_contents('${FILE}');
$read = array(ReadSettingFromFile('enabled', $p), ReadSettingFromFile('layout', $p),
  ReadSettingFromFile('HostName', $p), ReadSettingFromFile('trailing', $p),
  ReadSettingFromFile('broken', $p), ReadSettingFromFile('enab', $p));
$d = array(DeleteSettingFromFile('enabled', $p), DeleteSettingFromFile('never-set', $p));
echo json_encode(array('w' => $w, 'afterWrite' => $afterWrite, 'read' => $read, 'd' => $d,
  'afterDelete' => file_get_contents('${FILE}'), 'playerUntouched' => !isset($settings['enabled'])));
`);
  expect(out.w).toEqual([true, true, true, true, false]);
  expect(out.afterWrite).toBe([
    'enabled = "1"',
    'layout = {"rows":[1,2],"name":"a \\"b\\""}',
    'HostName = "not a host name!"',
    'trailing = "kept"',
    '',
  ].join('\n'));
  expect(out.read).toEqual(['1', '{"rows":[1,2],"name":"a \\"b\\""}', 'not a host name!', 'kept', false, false]);
  expect(out.d).toEqual([true, true]);
  expect(out.afterDelete).toBe([
    'layout = {"rows":[1,2],"name":"a \\"b\\""}',
    'HostName = "not a host name!"',
    'trailing = "kept"',
    '',
  ].join('\n'));
  expect(out.playerUntouched).toBe(true);
});

test('comment and stray lines in a hand-edited file are not read as settings', () => {
  writeFile(FILE, [
    '; a comment',
    '# another',
    'stray line',
    '',
    'kept = "yes"',
    'quoted="a=b"',
  ].join('\n') + '\n');
  writeFile(`${CONFIG}/plugin.fpp-tests-empty`, '');
  const out = settingsPhp(`
echo json_encode(array(
  'parsed' => custom_parse_ini_file('${FILE}'),
  'empty' => ReadSettingFromFile('kept', 'fpp-tests-empty'),
  'missing' => ReadSettingFromFile('kept', 'fpp-tests-no-such-plugin'),
  'save' => WriteSettingToFile('added', '2', '${PLUGIN}'),
  'after' => file_get_contents('${FILE}'),
));
`);
  expect(out.parsed).toEqual({ kept: 'yes', quoted: 'a=b' });
  expect(out.empty).toBe(false);
  expect(out.missing).toBe(false);
  expect(out.save).toBe(true);
  expect(out.after).toBe('kept = "yes"\nquoted = "a=b"\nadded = "2"\n');
});

test('an atomic write that cannot finish leaves the old file and no temp behind', () => {
  inPlayer('mkdir', '-p', `${CONFIG}/a-directory/inside`);
  writeFile(`${CONFIG}/existing.json`, '{"old":true}');
  inPlayer('chmod', '640', `${CONFIG}/existing.json`);
  const out = settingsPhp(`
$noDir = WriteFileAtomic('${CONFIG}/no-such-dir/x.json', '{}');
$ontoDir = WriteFileAtomic('${CONFIG}/a-directory', '{}');
$ok = WriteFileAtomic('${CONFIG}/existing.json', '{"new":true}');
clearstatcache();
echo json_encode(array(
  'noDir' => $noDir, 'ontoDir' => $ontoDir, 'stillDir' => is_dir('${CONFIG}/a-directory/inside'),
  'ok' => $ok, 'content' => file_get_contents('${CONFIG}/existing.json'),
  'mode' => sprintf('%o', fileperms('${CONFIG}/existing.json') & 0777),
  'left' => array_values(array_diff(scandir('${CONFIG}'), array('.', '..'))),
));
`);
  expect(out).toEqual({
    noDir: false, ontoDir: false, stillDir: true,
    ok: true, content: '{"new":true}', mode: '640',
    left: ['a-directory', 'existing.json'],
  });
});
