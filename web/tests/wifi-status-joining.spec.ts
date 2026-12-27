import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { WLAN, addWlan, removeStubs, removeWlan, stub } from './wifi-stubs';

// The Network page's WiFi status while the adapter is joining: it names the
// network and the state, and blames neither the password nor the range.
// (wifi-status-reasons.spec.ts has the states it can say more about.)

test.skip(!container, 'adds an interface and stand-in tools inside the run-web.sh container');

const CONFIG = `/home/fpp/media/config/interface.${WLAN}`;
const HOME = 'fpp-tests-home';

test.beforeEach(() => {
  addWlan();
  inPlayer('sh', '-c', `printf 'INTERFACE="${WLAN}"\\nPROTO="dhcp"\\nSSID="${HOME}"\\nPSK="secret12"\\n' > ${CONFIG}`);
});
test.afterEach(() => {
  removeStubs();
  removeWlan();
  inPlayer('rm', '-f', CONFIG);
});

for (const state of ['ASSOCIATING', 'FPP_TESTS_NEW_STATE']) {
  test(`${state} is connecting`, async ({ request }) => {
    stub('wpa_cli', [[`-i ${WLAN} status`, `wpa_state=${state}\naddress=02:00:00:00:00:09\n`]]);
    stub('iw', [
      [`dev ${WLAN} scan dump*`, `BSS 02:aa:bb:cc:dd:02(on wlan9)\n\tfreq: 2437\n\tsignal: -45.00 dBm\n\tSSID: ${HOME}\n`],
      [`dev ${WLAN} link*`, 'Not connected.\n'],
    ]);
    stub('journalctl', [[`-u wpa_supplicant@${WLAN} *`, '-- No entries --\n']]);
    const r = await (await request.get(`/api/network/wifi/status/${WLAN}`)).json();
    expect(r).toMatchObject({ connected: false, wpa_state: state, reason: `Connecting to '${HOME}'... (${state})` });
  });
}
