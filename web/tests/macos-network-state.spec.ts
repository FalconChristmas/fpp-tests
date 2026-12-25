import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { php } from './privacy-helpers';
import { exists, putFile } from './settings-file';

// The interfaces a Mac reports (network_list_interfaces_obj()): which ones
// have an address, which got it from DHCP, and the Wi-Fi one's signal, for
// the header bar and MultiSync.  They come from ipconfig and, up to macOS
// 14.3, airport; stand-ins here, answering as those do.

test.skip(!container, 'puts stand-in tools inside the run-web.sh container');

const IPCONFIG = '/usr/local/bin/ipconfig';
const AIRPORT_DIR = '/System/Library/PrivateFrameworks/Apple80211.framework/Versions/Current/Resources';
const AIRPORT = `${AIRPORT_DIR}/airport`;
const SUMMARIES = ['en0', 'en1', 'en2'].map((i) => `/tmp/fpp-tests-ipconfig-${i}`);

const summary = (type: string, ip?: string, method = 'DHCP') => `<dictionary> {
  Hashed-BSSID : 00
${ip ? `  IPv4 : <array> {
    0 : <dictionary> {
      Addresses : <array> {
        0 : ${ip}
      }
      ConfigMethod : ${method}
      SubnetMasks : <array> {
        0 : 255.255.255.0
      }
    }
  }
` : ''}  InterfaceType : ${type}
  LinkStatusActive : ${ip ? 'TRUE' : 'FALSE'}
}
`;

let made = false;
test.beforeEach(() => {
  made = false;
  expect(exists(IPCONFIG) || exists(AIRPORT), 'already in the player').toBe(false);
  made = true;
  putFile(SUMMARIES[0], summary('WiFi', '192.0.2.10'));
  putFile(SUMMARIES[1], summary('Ethernet', '192.0.2.20', 'Manual'));
  putFile(SUMMARIES[2], summary('Ethernet'));
  putFile(IPCONFIG, '#!/bin/sh\ncase "$1" in getiflist) echo "en0 en1 en2" ;; getsummary) cat "/tmp/fpp-tests-ipconfig-$2" ;; esac\n');
  inPlayer('chmod', '755', IPCONFIG);
});
// The folders too, as far as they are empty.
const removeAirport = () => inPlayer('sh', '-c', `rm -f ${AIRPORT}; rmdir -p ${AIRPORT_DIR} 2>/dev/null || true`);
test.afterEach(() => {
  if (!made) return;
  removeAirport();
  inPlayer('rm', '-f', IPCONFIG, ...SUMMARIES);
});

const list = () => JSON.parse(php("$settings['Platform'] = 'MacOS';\necho '@@', json_encode(network_list_interfaces_obj());").split('@@')[1]);
const airport = (rssi: number) => {
  inPlayer('mkdir', '-p', AIRPORT_DIR);
  putFile(AIRPORT, '#!/bin/sh\n[ "$1" = -I ] || exit 1\n' +
    `printf '     agrCtlRSSI: ${rssi}\\n     agrExtRSSI: 0\\n    agrCtlNoise: -92\\n     lastTxRate: 400\\n           SSID: fpp-tests-home\\n'\n`);
  inPlayer('chmod', '755', AIRPORT);
};

test("a Mac's interfaces with an address are listed, with DHCP and the Wi-Fi signal", () => {
  const address = (ip: string, label: string) => [{ family: 'inet', local: ip, label }];
  const wifi = { ifindex: 0, ifname: 'en0', addr_info: address('192.0.2.10', 'en0'), flags: ['DYNAMIC'] };
  const wired = { ifindex: 1, ifname: 'en1', addr_info: address('192.0.2.20', 'en1'), flags: [] };
  for (const [rssi, desc] of [[-45, 'excellent'], [-55, 'good'], [-65, 'fair'], [-75, 'weak']] as const) {
    airport(rssi);
    expect(list(), `${rssi} dBm`).toEqual([
      { ...wifi, wifi: { interface: 'en0', level: String(rssi), unit: 'dBm', noise: '-92', rate: '400', desc } }, wired]);
  }
  // A newer macOS has no airport: no signal, rather than a made-up one.
  removeAirport();
  expect(list()).toEqual([wifi, wired]);
});
