import { test, expect } from './fixtures';

// Proxied Hosts: a row is selected with the keyboard, for Delete.  Nothing
// here saves: the page's table is what is checked.

test('a proxy is selected with Tab and Space, and Delete removes it', async ({ page }) => {
  // Regression: 38ac318114 (#3467).  Rows could be selected with the mouse only,
  // so Delete could not be reached without one.
  await page.route((u) => u.pathname === '/api/proxies', (route) => route.fulfill({
    json: ['192.0.2.1', '192.0.2.2', '192.0.2.3'].map((host) => ({ host, description: 'fpp-tests', dhcp: false })) }));
  await page.goto('/proxies.php');
  const rows = page.locator('#proxyTable > tbody > tr');
  await expect(rows).toHaveCount(3);
  await rows.nth(1).locator('input.ipaddress').focus();
  await page.keyboard.press('Shift+Tab');
  await expect(rows.nth(1)).toBeFocused();
  await page.keyboard.press('Space');
  await expect(page.locator('#btnDelete')).toBeEnabled();
  await page.locator('#btnDelete').focus();
  await page.keyboard.press('Enter');
  await expect(rows).toHaveCount(2);
  expect(await rows.locator('input.ipaddress').evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value)))
    .toEqual(['192.0.2.1', '192.0.2.3']);
});
