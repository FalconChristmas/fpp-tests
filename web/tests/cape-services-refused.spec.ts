import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { FakeHttps } from './fake-https';
import { setSettingInFile, settingInFile, snapshotSettings } from './settings-file';

// The outside services the Cape Info page's API talks to, when they are not
// what they should be: an entry in the vendor index with no web address, and
// a signing service that cannot be reached for a voucher.  Working ones are in
// cape-eeprom-vendors-api.spec.ts and cape-voucher-redemption.spec.ts.

test.skip(!container, 'stands in for the services inside the run-web.sh container');

test.describe('the vendor index', () => {
  const HOST = 'raw.githubusercontent.com', VENDOR = 'www.fpp-tests-vendor.invalid';
  const CACHE = '/home/fpp/media/tmp/eepromVendors.json', CSP = '/opt/fpp/etc/apache2.csp', KEPT = '/tmp/fpp-tests-csp';
  let fake: FakeHttps;
  test.beforeEach(() => {
    fake = new FakeHttps([HOST, VENDOR]);
    fake.start();
    inPlayer('sh', '-c', `rm -f ${CACHE}; cp -a ${CSP} ${KEPT}`);
  });
  // The API has the page's policy made again in the background.
  test.afterEach(() => {
    fake.stop();
    inPlayer('sh', '-c', `for i in $(seq 100); do pgrep -f '[M]anageApacheContentPolicy' > /dev/null || break; sleep 0.2; done
      rm -f ${CACHE}; cp -a ${KEPT} ${CSP}; rm -f ${KEPT}; apache2ctl graceful`);
  });

  test('an entry that is not a web address is not opened, and the rest are still listed', async ({ request }) => {
    inPlayer('sh', '-c', `echo '{"name": "from a file", "capes": {}}' > /tmp/fpp-tests-vendor.json`);
    fake.routes({
      [`${HOST} /FalconChristmas/fpp-data/master/eepromVendors.json`]: { json: { vendors: [
        { name: 'File', url: 'file:///tmp/fpp-tests-vendor.json' }, { name: 'None' }, { name: 'Good', url: ` https://${VENDOR}/list.json ` }] } },
      [`${VENDOR} /list.json`]: { json: { name: 'Good Vendor', capes: {} } },
    });
    const got = await (await request.get('/api/cape/eeprom/vendors')).json();
    expect(got.vendors.map((v: any) => v.name)).toEqual(['Good Vendor']);
    expect(JSON.stringify(got.vendors)).not.toContain('from a file');
    // Not even tried: a failed try would be listed.
    expect(got.errors ?? []).toEqual([]);
    inPlayer('rm', '-f', '/tmp/fpp-tests-vendor.json');
  });
});

test('a voucher is not used up when the signing service cannot be reached, and why is said', async ({ request }) => {
  const restore = snapshotSettings();
  try {
    setSettingInFile('voucherRedeemed', undefined);
    // Nothing listens there.
    setSettingInFile('SigningAPIHost', '127.0.0.1:9');
    const r = await request.post('/api/cape/eeprom/voucher', { data: { voucher: 'V-1', first_name: 'A', last_name: 'B', email: 'a@example.com', password: 'pw' } });
    expect(await r.json()).toEqual({ Status: 'ERROR', Message: 'Could not contact signing website https://127.0.0.1:9.  RC: 0' });
    expect(settingInFile('voucherRedeemed')).toBeUndefined();
  } finally {
    restore();
  }
});
