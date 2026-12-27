import { test, expect } from './fixtures';

// The Channel Inputs page when a save cannot go through.

test('DMX inputs that could not be saved say so', async ({ page }) => {
  await page.route('**/api/channel/output/dmxInputs', (r) => (r.request().method() === 'POST' ? r.fulfill({ status: 500, body: '' }) : r.continue()));
  await page.goto('/channelinputs.php');
  await expect.poll(() => page.evaluate(() => (window as any).$.active)).toBe(0);
  await page.evaluate(() => (window as any).SaveDMX());
  await expect(page.locator('.modal.show')).toContainText('Unable to save DMX Inputs');
  await expect(page.locator('.jGrowl-notification', { hasText: 'DMX Inputs Saved' })).toHaveCount(0);
});
