import { test, expect } from './fixtures';
import { recordWrites } from './fail-api';

// "Preview data" in Settings > Privacy (PreviewStatistics() in fpp.js) shows
// what this player would send as usage statistics, so a user can see it
// before allowing it.  What is shown has to be the statistics themselves, and
// looking must not send them.

test('Preview data shows the statistics this player would send, and sends nothing', async ({ page }) => {
  const sends = recordWrites(page, (u) => u.pathname.startsWith('/api/statistics'));
  await page.goto('/settings.php#settings-privacy');
  const table = page.locator('#settings-privacy #privacyTable');
  await expect(table).toBeVisible();
  // Collecting them can take a while on a player that has none yet.
  const answered = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/statistics/usage', { timeout: 60_000 });
  await table.getByRole('link', { name: 'Preview data' }).click();
  const popup = page.locator('#statsPreviewPopup');
  await expect(popup).toBeVisible();
  await expect(popup).toContainText('Statistics Preview');
  const stats = await (await answered).json();
  expect(Object.keys(stats).length).toBeGreaterThan(3);
  const shown = page.locator('#statsPreviewDiv');
  await expect(shown).not.toHaveText('Loading...');
  expect(JSON.parse((await shown.textContent())!)).toEqual(stats);
  expect(sends).toEqual([]);
});
