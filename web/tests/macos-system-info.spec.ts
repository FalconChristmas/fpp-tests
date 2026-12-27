import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { phpWithFiles } from './fake-files';

// What an FPP on a Mac says of itself (api/system/info, MultiSync, the
// header's memory and CPU): macOS has no /proc and no iproute2, so it all
// comes from macOS's own commands, stood in for here with their real output
// format.  The interfaces' details are in macos-network-state.spec.ts.

test.skip(!container, 'puts stand-in tools inside the run-web.sh container');

const TOOLS: Record<string, string> = {
  ipconfig: `case "$1 $2" in
"getiflist ") echo "en0 en1 " ;;
"getsummary en0") printf '<dictionary> {\\n  IPv4 : <array> {\\n    0 : <dictionary> {\\n      Addresses : <array> {\\n        0 : 192.0.2.10\\n      }\\n      SubnetMasks : <array> {\\n        0 : 255.255.255.0\\n      }\\n    }\\n  }\\n  InterfaceType : WiFi\\n}\\n' ;;
*) printf '<dictionary> {\\n  InterfaceType : Ethernet\\n}\\n' ;;
esac`,
  memory_pressure: "printf 'The system has 17179869184 (1048576 pages with a page size of 16384).\\n\\nSystem-wide memory free percentage: 63%%\\n'",
  ps: "[ \"$*\" = \"-A -o %cpu\" ] && printf '%%CPU\\n 12.5\\n  3.0\\n' || exec /usr/bin/ps \"$@\"",
  sw_vers: 'echo 15.2',
};
let made = false;
test.beforeEach(() => {
  made = false;
  for (const t of Object.keys(TOOLS)) expect(inPlayer('sh', '-c', `ls /usr/local/bin/${t} 2>/dev/null || true`), `already in the player: ${t}`).toBe('');
  made = true;
  for (const [t, s] of Object.entries(TOOLS)) {
    inPlayer('sh', '-c', `printf '%s\\n' "$1" > /usr/local/bin/${t}; chmod 755 /usr/local/bin/${t}`, 'sh', `#!/bin/sh\n${s}`);
  }
});
test.afterEach(() => { if (made) inPlayer('sh', '-c', `cd /usr/local/bin && rm -f ${Object.keys(TOOLS).join(' ')}`); });

test('a Mac reports its version, addresses, interfaces, memory and CPU', () => {
  const got = JSON.parse(phpWithFiles({ '/proc/meminfo': null }, `$skipJSsettings = 1;
    chdir('/opt/fpp/www');
    require_once 'config.php';
    require_once 'common.php';
    $settings['Platform'] = 'MacOS';
    $info = GetSystemInfoJsonInternal(false, true);
    $mem = get_server_memory_info();
    echo '@@', json_encode(array('os' => $info['OSRelease'], 'ips' => $info['IPs'], 'interfaces' => network_list_interfaces_array(),
      'memory' => $mem['usage_percent'], 'cpu' => get_cpu_stats_raw()));`).split('@@')[1]);
  expect(got).toEqual({
    os: '15.2',
    ips: ['192.0.2.10'],  // and not the subnet mask, which is listed the same way
    interfaces: ['en0', 'en1'],
    memory: 37,           // the command gives what is free
    cpu: { mac: 15.5 },
  });
});
