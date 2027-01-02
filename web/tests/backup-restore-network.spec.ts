import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { container, inPlayer } from './container';
import { exists, putFile, readFile, snapshotSettings } from './settings-file';

// Restoring a configuration backup's network section, without "Keep existing
// network settings", took each key of the section as a file name under
// config/ and wrote its lines there, so a crafted backup wrote whatever
// config file it named.  Fixed in fpp 2144bf8bf ("fix(security): restore only
// interface configs from a backup's network section"): a key must be an
// interface config (interface.<ifname>).
//
// Only the Backup page's own form reaches this: the API and setup wizard
// restores always keep the network settings.

const CONFIG = '/home/fpp/media/config';

test.skip(!container, 'needs the player run-web.sh serves (FPP_TESTS_WEB_CONTAINER)');

test('a backup restore writes only interface configs from its network section', async ({ request }) => {
  const backup = {
    fpp_backup_version: '8.0',
    network: {
      'interface.fpptest0': [['INTERFACE=fpptest0', 'PROTO=dhcp']],
      'fpp-tests-injected': [['X=1']],
    },
  };
  try {
    const r = await request.post('/backup.php', {
      multipart: {
        btnRestoreConfig: '1',
        restorearea: 'network',
        conffile: { name: 'fpp-tests.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(backup)) },
      },
    });
    expect(r.ok()).toBe(true);
    // The control: the interface in the same section was restored.
    expect(inPlayer('sh', '-c', `cat ${CONFIG}/interface.fpptest0 2>/dev/null || true`)).toContain('INTERFACE=fpptest0');
    expect(inPlayer('sh', '-c', `test -e ${CONFIG}/fpp-tests-injected && echo written || echo absent`).trim(),
      'the restore wrote a file the network section named').toBe('absent');
  } finally {
    inPlayer('rm', '-f', `${CONFIG}/interface.fpptest0`, `${CONFIG}/fpp-tests-injected`);
  }
});

// The default gateway and the static DHCP leases.  d57649ef6 moved the gateway
// out of the interface files into config/gateway, which no backup had; and
// 2144bf8bf, above, kept leases.<ifname> out of a restore along with the rest.
// Fixed in fpp 201513f2e (#3295) and, for an older backup, d60385759.
const IF = 'fpptest0';
const GATEWAY = `${CONFIG}/gateway`, LEASES = `${CONFIG}/leases.${IF}`, IFACE = `${CONFIG}/interface.${IF}`;
const STATIC = [`INTERFACE="${IF}"`, 'PROTO="static"', 'ADDRESS="192.0.2.44"', 'NETMASK="255.255.255.0"'];
const LEASE = '[DHCPServerStaticLease]\nMACAddress=02:00:00:00:08:11\nAddress=192.0.2.60\n\n' +
  '[DHCPServerStaticLease]\nMACAddress=02-00-00-00-08-12\nAddress=192.0.2.61\n\n';

test.describe('the gateway and the static DHCP leases', () => {
  let gateway: string | null = null;
  let restoreSettings = () => {};
  test.beforeEach(() => {
    gateway = exists(GATEWAY) ? readFile(GATEWAY) : null;
    restoreSettings = snapshotSettings();
  });
  test.afterEach(() => {
    restoreSettings();
    inPlayer('rm', '-f', GATEWAY, LEASES, IFACE, '/fpp_restored');
    if (gateway !== null) putFile(GATEWAY, gateway);
  });

  // The Backup page's form, "Keep existing network settings" not ticked; the page it answers with.
  const restore = async (request: APIRequestContext, network: object, keep = false) => {
    const r = await request.post('/backup.php', {
      multipart: {
        btnRestoreConfig: '1',
        restorearea: 'network',
        ...(keep ? { keepExitingNetwork: 'true' } : {}),
        conffile: {
          name: 'fpp-tests.json', mimeType: 'application/json',
          buffer: Buffer.from(JSON.stringify({ fpp_backup_version: '8.0', network })),
        },
      },
    });
    expect(r.ok()).toBe(true);
    return r.text();
  };

  test('a backup has both, and a restore brings both back', async ({ request }) => {
    putFile(GATEWAY, 'GATEWAY="192.0.2.1"\n');
    putFile(LEASES, LEASE);
    putFile(IFACE, STATIC.join('\n') + '\n');
    const made = await (await request.post('/api/backups/configuration', { data: 'fpp-tests gateway and leases' })).json();
    expect(made.success).toBe(true);
    const file = made.backup_file_path;
    let network;
    try {
      network = JSON.parse(readFile(file)).network;
    } finally {
      inPlayer('rm', '-f', file);
    }
    // Reflashed: neither is there.
    inPlayer('rm', '-f', GATEWAY, LEASES, IFACE);
    await restore(request, { [`interface.${IF}`]: network[`interface.${IF}`], [`leases.${IF}`]: network[`leases.${IF}`], gateway: network.gateway });
    expect(readFile(IFACE)).toContain('ADDRESS="192.0.2.44"');
    expect(exists(GATEWAY), 'the gateway was not restored').toBe(true);
    expect(readFile(GATEWAY).trim()).toBe('GATEWAY="192.0.2.1"');
    expect(exists(LEASES), 'the leases were not restored').toBe(true);
    expect(readFile(LEASES).trim()).toBe(LEASE.trim());
  });

  test('with "Keep existing network settings" ticked neither is touched', async ({ request }) => {
    putFile(GATEWAY, 'GATEWAY="198.51.100.1"\n');
    await restore(request, { gateway: [['GATEWAY="192.0.2.1"']], [`leases.${IF}`]: [LEASE.split('\n')] }, true);
    expect(readFile(GATEWAY)).toBe('GATEWAY="198.51.100.1"\n');
    expect(exists(LEASES)).toBe(false);
  });

  test("a backup with no gateway leaves this player's alone", async ({ request }) => {
    putFile(GATEWAY, 'GATEWAY="198.51.100.1"\n');
    await restore(request, { [`interface.${IF}`]: [STATIC] });
    expect(readFile(IFACE)).toContain('ADDRESS="192.0.2.44"');
    expect(readFile(GATEWAY)).toBe('GATEWAY="198.51.100.1"\n');
  });

  test('only static lease lines are restored to a leases file', async ({ request }) => {
    // fppinit copies the file into the interface's systemd-networkd config.
    await restore(request, { [`leases.${IF}`]: [[...LEASE.trim().split('\n'), '[Network]', 'DNS=203.0.113.6']] });
    expect(readFile(LEASES).trim()).toBe(LEASE.trim());
  });

  // Each entry is one line of the file.  One with a line break in it would add
  // lines that the Network page never writes.
  test('a value with a line break in it is not restored, and the lines beside it are', async ({ request }) => {
    await restore(request, {
      [`interface.${IF}`]: [[...STATIC, 'SSID="fpp-tests"\nINJECTED="1"', 'PSK="fpp-tests"\rINJECTED="2"', ['INJECTED="3"']]],
      [`leases.${IF}`]: [[...LEASE.trim().split('\n'), 'Address=192.0.2.62\n']],
      gateway: [['GATEWAY="192.0.2.1"', 'X="1"\nINJECTED="4"']],
    });
    expect(readFile(IFACE)).toBe(STATIC.join('\n') + '\n');
    expect(readFile(LEASES).trim()).toBe(LEASE.trim());
    expect(readFile(GATEWAY)).toBe('GATEWAY="192.0.2.1"\n');
  });

  // Boot moves it (setupNetwork() in FPPINIT_Network.cpp), but the Network
  // page showed no gateway until then, and saving the interface there dropped
  // the one in its file.
  test("an old backup's gateway, in the interface's file, becomes the player's if it has none", async ({ request }) => {
    const old = { [`interface.${IF}`]: [[...STATIC, 'GATEWAY="192.0.2.254"']] };
    inPlayer('rm', '-f', GATEWAY);
    await restore(request, old);
    expect((await (await request.get('/api/network/gateway')).json()).GATEWAY).toBe('192.0.2.254');
    // Left in the interface's file, boot would bring it back once the gateway is cleared.
    expect(readFile(IFACE)).not.toContain('GATEWAY');
    expect(readFile(IFACE)).toContain('NETMASK="255.255.255.0"');
    putFile(GATEWAY, 'GATEWAY="198.51.100.1"\n');
    await restore(request, old);
    expect(readFile(GATEWAY), "this player's own was replaced").toBe('GATEWAY="198.51.100.1"\n');
    expect(readFile(IFACE)).not.toContain('GATEWAY');
  });

  test("of an old backup's gateways the first static interface's is taken", async ({ request }) => {
    const other = { dhcp: `${CONFIG}/interface.fpptest1`, third: `${CONFIG}/interface.fpptest2` };
    try {
      inPlayer('rm', '-f', GATEWAY);
      const html = await restore(request, {
        'interface.fpptest1': [['INTERFACE="fpptest1"', 'PROTO="dhcp"', 'GATEWAY="203.0.113.1"']],
        [`interface.${IF}`]: [[...STATIC, 'GATEWAY="192.0.2.254"']],
        'interface.fpptest2': [['INTERFACE="fpptest2"', 'PROTO="static"', 'ADDRESS="198.51.100.9"', 'NETMASK="255.255.255.0"', 'GATEWAY="198.51.100.1"']],
      });
      expect(readFile(GATEWAY)).toBe('GATEWAY="192.0.2.254"\n');
      expect([...html.matchAll(/GW: ([^<]*)<br/g)].map((m) => m[1]), 'the gateway shown for both static interfaces').toEqual(['192.0.2.254', '192.0.2.254']);
    } finally {
      inPlayer('rm', '-f', other.dhcp, other.third);
    }
  });

  // config/gateway is for every static interface, whatever an old backup has
  // in the interface's own file.
  const shown = (html: string) => /GW: ([^<]*)<br/.exec(html)?.[1];

  test('the result shows the gateway the player will use', async ({ request }) => {
    const old = { [`interface.${IF}`]: [[...STATIC, 'GATEWAY="192.0.2.254"']] };
    putFile(GATEWAY, 'GATEWAY="198.51.100.1"\n');
    expect(shown(await restore(request, old)), "an old backup's gateway, which this player's own overrides").toBe('198.51.100.1');
    inPlayer('rm', '-f', GATEWAY);
    expect(shown(await restore(request, old)), "an old backup's gateway, with none here").toBe('192.0.2.254');
    expect(shown(await restore(request, { [`interface.${IF}`]: [STATIC], gateway: [['GATEWAY="192.0.2.1"']] }))).toBe('192.0.2.1');
  });

  test("the result shows a backup's values as text", async ({ request }) => {
    const html = await restore(request, {
      [`interface.${IF}`]: [['PROTO="static"', 'SSID="<i>fpp-tests-ssid</i>"', 'ADDRESS="<i>fpp-tests-address</i>"', 'NETMASK="<i>fpp-tests-netmask</i>"']],
      gateway: [['GATEWAY[]="1"']],
    });
    for (const name of ['ssid', 'address', 'netmask']) {
      expect(html).toContain(`&lt;i&gt;fpp-tests-${name}&lt;/i&gt;`);
      expect(html).not.toContain(`<i>fpp-tests-${name}`);
    }
    // And the page went on past the gateway that is a list.
    expect(shown(html)).toBe('');
    expect(html).toContain('REBOOT REQUIRED');
    expect(html).toContain('</html>');
  });
});
