import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container, inPlayer } from './container';
import { setSettingInFile, settingInFile, snapshotSettings } from './settings-file';

// The location lookup's offline fallback (GeoIPLocalFallback, api/geoip?
// nolookup=1, TimeZoneCoordinates) for a browser whose time zone is one of the
// names tzdata keeps only as a link: Chromium reports ICU's IDs, which for
// India is "Asia/Calcutta" (tzdata: Asia/Kolkata), for Ukraine "Europe/Kiev"
// (Europe/Kyiv), for Vietnam "Asia/Saigon" (Asia/Ho_Chi_Minh).  zone.tab
// lists only the canonical names.  geoip-local-fallback.spec.ts has the rest.

async function isolated(page: Page) {
  await page.route((u) => u.pathname.endsWith('/api/geoip'), (route) => {
    const url = new URL(route.request().url());
    if (!url.searchParams.has('nolookup')) return route.fulfill({ status: 502, json: { error: 'GeoIP lookup failed' } });
    return route.fallback();
  });
  await page.route('https://ipapi.co/**', (r) => r.abort('internetdisconnected'));
  await page.route('https://ipwho.is/**', (r) => r.abort('internetdisconnected'));
}

async function lookup(page: Page) {
  await isolated(page);
  await page.goto('/initialSetup.php', { waitUntil: 'commit' });
  await page.locator("input[value='Lookup Location']").waitFor({ state: 'visible', timeout: 10_000 });
  await page.evaluate(() => {
    for (const id of ['Latitude', 'Longitude']) (document.getElementById(id) as HTMLInputElement).value = '';
  });
  await page.locator("input[value='Lookup Location']").click();
  await expect(page.locator('.modal.show')).toContainText('its location was taken from this browser instead', { timeout: 30_000 });
}

test('the API places a link name where it places the zone it links to', async ({ request }) => {
  // Regression: 19679c309 ("fix(geoip): a browser that reports a legacy zone name gets coordinates, and the Time Zone list keeps its value").
  const at = async (tz: string) => (await (await request.get(`/api/geoip?nolookup=1&country=IN&timezone=${tz}`)).json()).fpp;
  expect(await at('Asia/Kolkata')).toMatchObject({ Latitude: '22.5333', Longitude: '88.3667' });
  for (const [alias, lat] of [['Asia/Calcutta', '22.5333'], ['Europe/Kiev', '50.4333'], ['Asia/Saigon', '10.75']]) {
    expect((await at(alias)).Latitude, alias).toBe(lat);
  }
});

test('a link name that zone.tab lists keeps its own coordinates, not those of the zone it links to', async ({ request }) => {
  // Arctic/Longyearbyen links to Europe/Oslo (60 N) but zone.tab places it at 78 N.
  const r = await (await request.get('/api/geoip?nolookup=1&country=NO&timezone=Arctic/Longyearbyen')).json();
  expect(r.timezone).toBe('Arctic/Longyearbyen');
  expect(r.fpp).toMatchObject({ Latitude: '78', Longitude: '16' });
});

test.describe('in India', () => {
  test.use({ timezoneId: 'Asia/Kolkata', locale: 'en-IN' });

  test("a browser in India is placed at its time zone's city", async ({ page }) => {
    // Regression: 19679c309 ("fix(geoip): a browser that reports a legacy zone name gets coordinates, and the Time Zone list keeps its value").
    await lookup(page);
    await expect(page.locator('#Latitude')).toHaveValue('22.5333');
    await expect(page.locator('#Longitude')).toHaveValue('88.3667');
  });

  test('the Settings page lookup keeps a time zone it cannot match instead of saving a non-zone', async ({ page }) => {
    // Regression: 19679c309 ("fix(geoip): a browser that reports a legacy zone name gets coordinates, and the Time Zone list keeps its value").
    // Chromium says Asia/Calcutta; this tzdata (Debian 13 without
    // tzdata-legacy) has no such file, so the Time Zone list has only
    // Asia/Kolkata.  $('#TimeZone').val() of a missing option empties the
    // select, and its change PUTs "null" (which the real API refuses with
    // 400, leaving the stored zone; '' would be accepted).  The saves are
    // answered here.
    await isolated(page);
    const saved: Record<string, string> = {};
    await page.route('**/api/settings/*', (route) => {
      if (route.request().method() !== 'PUT') return route.fallback();
      saved[new URL(route.request().url()).pathname.split('/').pop()!] = route.request().postData() ?? '';
      return route.fulfill({ json: { status: 'OK' } });
    });
    await page.goto('/settings.php?tab=Localization');
    const before = await page.locator('#TimeZone').inputValue();
    expect(before).not.toBe('');
    await page.locator("input[value='Lookup Location']").click();
    await expect(page.locator('.modal.show')).toContainText('its location was taken from this browser instead', { timeout: 30_000 });
    expect(await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone)).toBe('Asia/Calcutta');
    await expect.poll(() => Object.keys(saved)).toContain('TimeZone');
    // Every save the lookup set off is answered: they go out together, before
    // the dialog, and jQuery counts a request out of $.active only once its
    // handlers have run.
    await page.waitForFunction(() => (window as any).jQuery.active === 0);
    // Saved as the zone it links to, or not saved at all: never "null" (what
    // the emptied select sends) or "".
    expect(saved.TimeZone ?? before, 'TimeZone was sent as something that is not a zone').toMatch(/^(UTC|[A-Z][A-Za-z]+\/[A-Za-z_\/+-]+)$/);
    expect(await page.locator('#TimeZone').inputValue()).not.toBe('');
  });

  test.describe('finishing the setup wizard', () => {
    test.skip(!container, 'walks the setup wizard on the run-web.sh player');
    const CAPEDETECT = '/opt/fpp/src/fppcapedetect';
    let restore: () => void;
    test.beforeEach(() => {
      restore = snapshotSettings();
      setSettingInFile('initialSetup-02', '0');
      setSettingInFile('passwordEnable', '0');
      inPlayer('sh', '-c', `[ -e ${CAPEDETECT} ] && mv ${CAPEDETECT} ${CAPEDETECT}.fpp-tests || true`);
    });
    test.afterEach(() => {
      inPlayer('sh', '-c', `[ -e ${CAPEDETECT}.fpp-tests ] && mv ${CAPEDETECT}.fpp-tests ${CAPEDETECT} || true`);
      restore();
    });

    test('after the lookup, Finish completes and stores the zone the lookup found', async ({ page }) => {
      // Regression: 19679c309 ("fix(geoip): a browser that reports a legacy zone name gets coordinates, and the Time Zone list keeps its value").
      test.setTimeout(180_000);
      // Every save but the time zone is answered here; the time zone goes to
      // the real API, which refuses "null" and would take "".
      const sent: Record<string, string> = {};
      await page.route('**/api/settings/**', (r) => {
        if (r.request().method() !== 'PUT') return r.fallback();
        const k = decodeURIComponent(new URL(r.request().url()).pathname.replace('/api/settings/', ''));
        sent[k] = r.request().postData() ?? '';
        // initialSetup-02 is stored too, or the status page sends the browser back.
        return k === 'TimeZone' || k === 'initialSetup-02' ? r.fallback() : r.fulfill({ json: { status: 'OK' } });
      });
      page.on('dialog', (d) => d.accept());
      await lookup(page);
      await page.locator('.modal.show .modal-footer button').first().click();
      // As initial-setup.setup.ts walks it: US, no UI password.
      await page.selectOption('#LegalJurisdiction', 'US');
      if (!(await page.locator('#Latitude').inputValue())) {
        await page.fill('#Latitude', '22.5');
        await page.fill('#Longitude', '88.3');
      }
      for (const n of [2, 3, 4]) {
        await page.click('#setupNextBtn');
        await expect(page.locator(`.setupStep[data-step="${n}"]`)).toBeVisible({ timeout: 60_000 });
      }
      await page.selectOption('#passwordEnable', '0');
      if (await page.locator('#osPasswordEnable').isVisible()) await page.selectOption('#osPasswordEnable', '0');
      await page.click('#finishSetupBtn');
      // Where Finish ends up: the status page, or the wizard's error dialog.
      // A throw ends expect.poll at once, and Finish's navigation to the status
      // page can destroy the page under allInnerTexts(): poll on through it.
      await expect.poll(async () => {
        if (/index\.php/.test(page.url())) return 'status page';
        const shown = await page.locator('.modal.show, .ui-dialog:visible').allInnerTexts().catch(() => null);
        return shown === null ? 'navigating' : shown.join(' ').replace(/\s+/g, ' ').trim() || 'still waiting';
      }, { timeout: 60_000 }).toBe('status page');
      // The lookup puts the browser's zone in the list under the name the
      // list has (Asia/Calcutta -> Asia/Kolkata), and Finish stores it.
      expect(sent.TimeZone, 'the time zone sent').toBe('Asia/Kolkata');
      expect(settingInFile('TimeZone')).toBe('Asia/Kolkata');
    });
  });
});

