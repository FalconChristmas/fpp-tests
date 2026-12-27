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
