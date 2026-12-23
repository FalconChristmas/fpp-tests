import { test, expect } from './fixtures';
import { container, inPlayer } from './container';

// Regression: with no output interface saved yet, the E1.31/Art-Net/DDP page
// selected a fixed "eth0", and saving the outputs wrote it.  A box with no
// eth0 -- a Mac (en0), a Wi-Fi-only Pi (wlan0) -- then had its broadcast and
// multicast outputs fail with "Invalid interface ... eth0".  The page now
// selects what fppd's UDPOutput picks when none is set: in getifaddrs order the
// first interface with an IPv4 address whose name starts with "e", else the
// first with one (DefaultOutputInterface()).
// Fix: "fix(macos): close platform gaps in outputs, audio, fonts and the UI" in fpp.
//
// The container's own eth0 is its network, so a box without one can't be
// staged here: the choice is checked as a function with the interface lists a
// Mac and a Wi-Fi-only Pi report, and the page is checked on the container.

test.skip(!container, 'runs PHP inside the run-web.sh container');

function pick(interfaces: string[], addrs: Record<string, number[]>): string {
  // addrs: name -> address families, in getifaddrs order (2 = AF_INET)
  const php =
    'chdir("/opt/fpp/www"); $skipJSsettings = 1; require "config.php"; require_once "common.php";' +
    '$in = json_decode($argv[1], true); $a = array();' +
    'foreach ($in["addrs"] as $n => $fams) { $a[$n] = array("unicast" => array_map(fn($f) => array("family" => $f), $fams)); }' +
    'echo DefaultOutputInterface($in["interfaces"], $a);';
  return inPlayer('php', '-r', php, JSON.stringify({ interfaces, addrs })).trim();
}

test('the default interface is the one fppd would use, not a fixed eth0', () => {
  // A Mac: getiflist starts with adapters that have no address; en0 has one.
  expect(pick(['en4', 'en5', 'bridge0', 'en0'], { lo0: [2, 30], en4: [18], en5: [18], en0: [18, 2, 30], bridge0: [18] })).toBe('en0');
  // A Wi-Fi-only Pi.
  expect(pick(['wlan0'], { lo: [2], wlan0: [17, 2] })).toBe('wlan0');
  // A Pi with an unplugged Ethernet port: eth0 has no IPv4 address.
  expect(pick(['eth0', 'wlan0'], { lo: [2], eth0: [17], wlan0: [17, 2] })).toBe('wlan0');
  // Both up: the "e" name wins, as in fppd.
  expect(pick(['eth0', 'wlan0'], { lo: [2], eth0: [17, 2], wlan0: [17, 2] })).toBe('eth0');
  // Nothing has an address yet: the first listed interface.
  expect(pick(['eth0', 'wlan0'], { lo: [2] })).toBe('eth0');
});

test('the page selects the container\'s eth0 when no interface is saved', async ({ page }) => {
  const saved = inPlayer('sh', '-c', 'grep -s "^E131interface" /home/fpp/media/settings || true').trim();
  test.skip(saved !== '', 'an E131interface setting is saved in this player');
  await page.goto('/channeloutputs.php?t=' + Date.now());
  const options = await page.locator('#selE131interfaces option').allTextContents();
  expect(options, 'the control: the container lists eth0').toContain('eth0');
  // The saved outputs' interface (fpp.js) overrides the default; with none
  // saved the default stands.
  const cfg = inPlayer('sh', '-c', 'cat /home/fpp/media/config/channeloutputs.json 2>/dev/null || true');
  if (!/"interface"\s*:\s*"[^"]+"/.test(cfg)) {
    await expect(page.locator('#selE131interfaces')).toHaveValue('eth0');
  }
});
