import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';

// The Localization settings' Lookup Time Zone and Show On Map buttons, with
// the lookup's answer made up here: what it fills in, and what it leaves alone.

async function open(page: Page) {
  // Nothing a lookup sets is saved over the player's own settings.
  await page.route((u) => u.pathname.startsWith('/api/settings/'), (r) => (
    r.request().method() === 'PUT' ? r.fulfill({ json: { status: 'OK' } }) : r.fallback()));
  await page.goto('/settings.php?tab=Localization');
  await expect(page.locator('#TimeZone')).toBeVisible({ timeout: 15_000 });
}

test('Lookup Time Zone sets the zone and the region settings the page offers, and leaves the rest', async ({ page }) => {
  await open(page);
  let answer: object = { timezone: 'Europe/Berlin', fpp: { Locale: 'Canada', fppTestsNotHere: 'x', DateFormat: 'fpp-tests-no-such-format' } };
  await page.route((u) => u.pathname === '/api/geoip', (r) => r.fulfill({ json: answer }));
  const format = await page.locator('#DateFormat').inputValue();
  const lookup = page.locator('input[value="Lookup Time Zone"]');
  await lookup.click();
  await expect(page.locator('#TimeZone')).toHaveValue('Europe/Berlin');
  await expect(page.locator('#Locale')).toHaveValue('Canada');
  await expect(page.locator('#DateFormat'), 'a value the list does not have').toHaveValue(format);
  // An answer with no region sets the zone alone.
  answer = { timezone: 'America/Chicago' };
  await lookup.click();
  await expect(page.locator('#TimeZone')).toHaveValue('America/Chicago');
  await expect(page.locator('#Locale')).toHaveValue('Canada');
});

test('Show On Map opens the coordinates in the boxes, in a new tab', async ({ page, context }) => {
  await context.route(/^https:\/\/www\.google\.com\//, (r) => r.fulfill({ contentType: 'text/html', body: 'fpp-tests map' }));
  await open(page);
  await page.locator('#Latitude').evaluate((e) => { (e as HTMLInputElement).value = '12.5'; });
  await page.locator('#Longitude').evaluate((e) => { (e as HTMLInputElement).value = '-45.25'; });
  const popup = context.waitForEvent('page');
  await page.locator('input[value="Show On Map"]').click();
  const map = await popup;
  await map.waitForLoadState();
  expect(map.url()).toBe('https://www.google.com/maps/@12.5,-45.25,15z');
});
