import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { php, writeFile } from './privacy-helpers';

// Checks in network.php that guard what reaches root commands and the files
// fppinit reads at boot: the interface-name allow-list, the WiFi key check,
// and the atomic write of an interface's config.  Called in the player as the
// routes call them, against a scratch directory.

test.skip(!container, 'runs PHP inside the run-web.sh container');

const SCRATCH = '/tmp/fpp-tests-network-helpers';

function networkPhp(code: string): any {
  const out = php(`
chdir('/opt/fpp/www/api');
require_once '/opt/fpp/www/api/controllers/network.php';
${code}
`);
  return JSON.parse(out.trim().split('\n').pop()!);
}

test.afterEach(() => inPlayer('rm', '-rf', SCRATCH));

test('an interface name is a short kernel name with nothing a shell or path could use', () => {
  const out = networkPhp(`
$names = array('eth0', 'wlan0', 'br-lan.10', 'a23456789012345', 'a234567890123456', '.hidden', '-n', 'eth0/../x', 'eth 0', "eth0\\r", '', null, 5);
$out = array();
foreach ($names as $n) { $out[] = (bool) network_is_valid_interface_name($n); }
echo json_encode($out);
`);
  expect(out).toEqual([true, true, true, true, false, false, false, false, false, false, false, false, false]);
});

test('an interface name with a trailing newline is refused', () => {
  test.fail(true, 'network_is_valid_interface_name() anchors with $, which also matches before a final newline, so "eth0\\n" passes (FUTURE.md)');
  const out = networkPhp(`echo json_encode((bool) network_is_valid_interface_name("eth0\\n"));`);
  expect(out).toBe(false);
});

test('a WiFi key is open, a passphrase of 8 to 63 characters, or 64 hex digits', () => {
  const out = networkPhp(`
$keys = array('', '12345678', str_repeat('p', 63), str_repeat('p', 64), str_repeat('a1', 32), '1234567', null, 12345678, array('x'));
$out = array();
foreach ($keys as $k) { $out[] = network_is_valid_wpa_key($k); }
echo json_encode($out);
`);
  expect(out).toEqual([true, true, true, false, true, false, true, false, false]);
});

test('an interface file that cannot be replaced is left as it was, with no temp file beside it', () => {
  inPlayer('mkdir', '-p', `${SCRATCH}/interface.dir/inside`);
  writeFile(`${SCRATCH}/interface.eth9`, 'INTERFACE=eth9\nPROTO=dhcp\n');
  const out = networkPhp(`
$noDir = network_write_file_atomically('${SCRATCH}/missing/interface.eth9', "PROTO=static\\n");
$ontoDir = network_write_file_atomically('${SCRATCH}/interface.dir', "PROTO=static\\n");
$ok = network_write_file_atomically('${SCRATCH}/interface.eth9', "INTERFACE=eth9\\nPROTO=static\\n");
clearstatcache();
echo json_encode(array(
  'results' => array($noDir, $ontoDir, $ok),
  'content' => file_get_contents('${SCRATCH}/interface.eth9'),
  'mode' => sprintf('%o', fileperms('${SCRATCH}/interface.eth9') & 0777),
  'left' => array_values(array_diff(scandir('${SCRATCH}'), array('.', '..'))),
));
`);
  expect(out).toEqual({
    results: [false, false, true],
    content: 'INTERFACE=eth9\nPROTO=static\n',
    mode: '644',
    left: ['interface.dir', 'interface.eth9'],
  });
});
