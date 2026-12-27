import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { dropSettings, keepingSettings, php, readSettingsFile, setSettingInFile } from './privacy-helpers';

// The privacy consent record and the rules of each jurisdiction with inputs
// a page does not send but a script, a restored backup or a damaged file
// can.  What is not known is always the strict answer.

test.skip(!container, 'needs the player run-web.sh serves (FPP_TESTS_WEB_CONTAINER)');

test('a consent without settings, with a date that is none or a setting that is none, does not get into the record', async ({ request }) => {
  await keepingSettings(async () => {
    const stamp = async (data: unknown) => (await request.post('/api/privacy/consent', { data })).json();
    const before = readSettingsFile();
    for (const bad of [{ via: 'wizard', date: '' }, { via: 'wizard', settings: 'statsPublish' }]) {
      expect(await stamp(bad)).toEqual({ Status: 'Error', Message: 'expected a settings object' });
    }
    expect(readSettingsFile(), 'a refused consent changed the settings').toBe(before);

    const got = await stamp({ via: 'settings', date: 'yesterday <b>', settings: { ShareCrashData: '1', gitHubPAT: 'fpp-tests', emailAddress2: 'x' } });
    expect(got.Status).toBe('OK');
    // The player's own clock instead.
    const at = Date.parse(got.consent.settings.ShareCrashData.date);
    expect(got.consent.settings.ShareCrashData.date).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect(Math.abs(at - Date.now())).toBeLessThan(600_000);
    expect(Object.keys(got.consent.settings)).not.toContain('gitHubPAT');
    expect(Object.keys(got.consent.settings)).not.toContain('emailAddress2');
  });
});

test('a consent record that is damaged or gone vouches for nothing, and can be given again', async ({ request }) => {
  await keepingSettings(async () => {
    const consent = async () => (await request.get('/api/privacy/consent')).json();
    const record = (text: string) => {
      dropSettings('privacyConsent');
      inPlayer('sh', '-c', 'printf "privacyConsent = %s\\n" "$1" >> /home/fpp/media/settings', 'sh', text);
    };
    setSettingInFile('ShareCrashData', '1');
    dropSettings('privacyConsent');
    let c = await consent();
    expect([c.consent, c.shortfall]).toEqual([null, 'absent']);
    expect(c.drift, 'nothing was consented to').toContain('ShareCrashData');
    expect((await (await request.get('/api/statistics/usage?force=1')).json()).consent, 'a stamp out of nowhere').toEqual([]);

    record(JSON.stringify({ settings: 'gone', version: 1 }));
    expect((await consent()).drift).toContain('ShareCrashData');
    expect((await (await request.post('/api/privacy/consent', { data: { via: 'settings', date: '2026-03-01T10:00:00Z', settings: { ShareCrashData: '1' } } })).json()).Status).toBe('OK');
    c = await consent();
    expect(c.consent.settings).toEqual({ ShareCrashData: { value: '1', date: '2026-03-01T10:00:00Z', via: 'settings' } });
    expect(c.drift).not.toContain('ShareCrashData');
    // A setting that is not in the file has not drifted: there is nothing to compare.
    dropSettings('FetchVendorLogos');
    expect((await consent()).drift).not.toContain('FetchVendorLogos');
    setSettingInFile('ShareCrashData', '3');
    expect((await consent()).drift, 'the control').toContain('ShareCrashData');
  });
});

test('without its list of jurisdictions a player asks before it sends anything', async ({ request, page }) => {
  const LIST = '/opt/fpp/etc/jurisdictions.json';
  const strict = async (code: string) => JSON.parse(php(`require_once 'jurisdiction.inc';
    echo json_encode(array(jurisdictionRequiresPriorOptIn('${code}'), jurisdictionForCountry('US'), jurisdictionPriorOptInMap()));`));
  expect((await strict('US')).slice(0, 2), 'the control').toEqual([false, 'US']);
  expect((await strict('fpp-tests-nowhere'))[0], 'a jurisdiction the list does not have').toBe(false);
  inPlayer('mv', LIST, `${LIST}.fpp-tests`);
  try {
    expect(await strict('US')).toEqual([true, '', []]);
    expect(await (await request.get('/api/options/LegalJurisdiction')).json()).toEqual([]);
    // The wizard still opens.
    await page.goto('/initialSetup.php');
    await expect(page.locator('#LegalJurisdiction')).toBeAttached();
    expect(await page.evaluate('Object.keys(PRIVACY_PRIOR_OPT_IN).length')).toBe(0);
  } finally {
    inPlayer('mv', `${LIST}.fpp-tests`, LIST);
  }
});

test('Lookup leaves alone what it cannot tell from the country, and takes the EU from the service for one it does not list', () => {
  const got = JSON.parse(php(`require_once 'api/controllers/geoip.php';
    echo json_encode(array_map('GeoIPSuggestedSettings', array(
      array('city' => 'fpp-tests'), array('country_code' => 'us'), array('country_code' => 'ZZ'), array('country_code' => 'ZZ', 'in_eu' => true))));`));
  expect(got[0]).toEqual([]);
  expect(got[1], 'the control').toMatchObject({ LegalJurisdiction: 'US', WifiRegulatoryDomain: 'US' });
  expect(got[2]).toEqual([]);
  expect(got[3]).toEqual({ LegalJurisdiction: 'EU' });
});
