import { test, expect } from './fixtures';
import { container } from './container';
import { php } from './privacy-helpers';

// The checks in common.php that stand between a request and something that
// cannot be taken back: setting values that fppinit later uses in root
// commands or config files, the peer-address guard that keeps the proxy and
// remote-action routes off the player's own loopback, the path and download
// name helpers, and the identity check that keeps a shared serial from merging
// unrelated players.  Each is called as its callers call it, in the player.

test.skip(!container, 'runs PHP inside the run-web.sh container');

function commonPhp(code: string): any {
  return JSON.parse(php(code).trim().split('\n').pop()!);
}

test('setting values that reach root commands are held to their own form', () => {
  const out = commonPhp(`
$cases = array(
  array('InstalledCape', 'PiHat-F16_v2.0+x'), array('InstalledCape', '--None--'),
  array('InstalledCape', '-rf'), array('InstalledCape', 'cape name'),
  array('screensaverTimeout', ''), array('screensaverTimeout', '300'),
  array('screensaverTimeout', '5m'), array('screensaverTimeout', '-1'),
  array('TetherInterface', 'wlan0'), array('TetherInterface', ''),
  array('TetherInterface', 'wlan0;reboot'), array('TetherInterface', 'a b'),
  array('emailtoemail', '   '), array('emailtoemail', 'a@example.com, b@example.com'),
  array('emailtoemail', 'a@example.com,|/bin/sh'), array('emailtoemail', ':include:/etc/passwd'),
  array('emailfromuser', 'smtp-login'), array('emailfromuser', 'a:b'),
  array('AnyOtherSetting', "line\\rbreak"),
);
$out = array();
foreach ($cases as $c) { $out[] = IsValidSettingValue($c[0], $c[1]); }
echo json_encode($out);
`);
  expect(out).toEqual([
    true, true, false, false,
    true, true, false, false,
    true, true, false, false,
    true, true, false, false,
    true, false,
    false,
  ]);
});

test('a peer address is refused when it is loopback or unspecified in any form', () => {
  const out = commonPhp(`
$addrs = array('192.0.2.10', '127.0.0.1', '127.8.8.8', '0.0.0.0', '::ffff:127.0.0.1', '::ffff:192.0.2.10',
  '::ffff:0.0.0.0', '::1', '::', '2001:db8::1', 'fe80::1', 'not-an-address', '');
$allowed = array();
foreach ($addrs as $a) { $allowed[$a] = RemotePeerAddressAllowed($a); }
echo json_encode(array(
  'allowed' => $allowed,
  'host' => array(IsRemotePeerHost(''), IsRemotePeerHost(null), IsRemotePeerHost('localhost'), IsRemotePeerHost('a.localhost'), IsRemotePeerHost('::1'), IsRemotePeerHost('192.0.2.10')),
  'connect' => array(RemotePeerConnectHost('127.0.0.1'), RemotePeerConnectHost('[::1]'), RemotePeerConnectHost('192.0.2.10'), RemotePeerConnectHost('[2001:db8::1]')),
  'pin' => array(RemotePeerPinCurl(curl_init(), 'http://127.0.0.1/api/fppd/status'), RemotePeerPinCurl(curl_init(), 'http://[2001:db8::1]:8080/')),
));
`);
  expect(out.allowed).toEqual({
    '192.0.2.10': true, '127.0.0.1': false, '127.8.8.8': false, '0.0.0.0': false,
    '::ffff:127.0.0.1': false, '::ffff:192.0.2.10': true, '::ffff:0.0.0.0': false,
    '::1': false, '::': false, '2001:db8::1': true, 'fe80::1': true,
    'not-an-address': false, '': false,
  });
  expect(out.host).toEqual([false, false, false, false, false, true]);
  expect(out.connect).toEqual([null, null, '192.0.2.10', '[2001:db8::1]']);
  expect(out.pin).toEqual([false, true]);
});

test('a peer name is pinned to the address it was judged by', () => {
  // The player's own host name resolves (Docker's /etc/hosts) to its
  // non-loopback address: allowed, and what curl and rsync are pointed at.
  const out = commonPhp(`
$name = gethostname();
$addr = trim(shell_exec('getent ahostsv4 ' . escapeshellarg($name) . ' | head -n1 | cut -d" " -f1'));
$first = RemotePeerPinnedAddresses($name);
$ch = curl_init();
echo json_encode(array(
  'addr' => $addr,
  'pinned' => $first,
  'connect' => RemotePeerConnectHost($name),
  'pin' => RemotePeerPinCurl($ch, "http://$name/api/fppd/status"),
));
`);
  expect(out.addr).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
  expect(out.addr.startsWith('127.')).toBe(false);
  expect(out.pinned).toContain(out.addr);
  expect(out.connect).toBe(out.pinned[0]);
  expect(out.pin).toBe(true);
});

test('path, credential and download-name helpers refuse what is not theirs', () => {
  const out = commonPhp(`
$cfg = $settings['configDirectory'];
echo json_encode(array(
  'within' => array(PathIsWithin('/a/b', '/a'), PathIsWithin('/a', '/a/'), PathIsWithin('/ab', '/a'),
    PathIsWithin('/a/b', ''), PathIsWithin(null, '/a'), PathIsWithin('/a/b', array('/a'))),
  'credential' => array(ConfigPathIsCredential("$cfg/.htpasswd"), ConfigPathIsCredential("$cfg/interface.wlan0"),
    ConfigPathIsCredential("$cfg/sub/.hidden/x"), ConfigPathIsCredential("$cfg/sub/interface.wlan0"),
    ConfigPathIsCredential("$cfg/schedule.json"), ConfigPathIsCredential('/etc/.htpasswd'), ConfigPathIsCredential(null)),
  'download' => array(SanitizeDownloadFilename('..'), SanitizeDownloadFilename(''), SanitizeDownloadFilename('/x/'),
    SanitizeDownloadFilename("a\\\\b\\r\\n\\"c.fseq"), SanitizeDownloadFilename("it's.zip")),
));
`);
  expect(out.within).toEqual([true, true, false, false, false, false]);
  expect(out.credential).toEqual([true, true, true, false, false, false, false]);
  expect(out.download).toEqual(['download', 'download', 'x', 'bc.fseq', "it's.zip"]);
});

test('a truncated or shared board serial is not taken for an identity', () => {
  const out = commonPhp(`
$ids = array(null, 42, 'MAC:00:11:22:33:44:55', '1234BBBK5678', '1234BBBK12', 'M1-1234BBBK12',
  '1234GPB12345', '1234GPB1234A', '1741GPB4', '0000-0000', 'ffff:ffff', 'tobefilledbyoem', 'To Be Filled By OEM',
  'a1b2c3d4e5f6');
$out = array();
foreach ($ids as $id) { $out[] = isValidSystemUUID($id); }
echo json_encode($out);
`);
  expect(out).toEqual([
    false, false, false, true, false, false,
    true, false, false, false, false, false, false,
    true,
  ]);
});
