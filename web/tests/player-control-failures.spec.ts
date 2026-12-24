import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';

// A player button whose request did not land says so: the show is still as
// it was, whatever was pressed.  Each request is answered with an error by
// the test, so nothing on the player is started or stopped.

async function press(page: Page, path: string, call: string, args: unknown[] = []) {
  let asked = 0;
  await page.route((u) => u.pathname === path, (route) => {
    if (route.request().method() === 'GET') return route.fallback();
    asked++;
    return route.fulfill({ status: 500, body: 'no' });
  });
  await page.goto('/index.php');
  await page.evaluate(([f, a]) => (window as any)[f as string](...(a as unknown[])), [call, args] as const);
  await expect.poll(() => asked).toBe(1);
}

for (const [what, path, call, args, said] of [
  ['Stop Gracefully', '/api/playlists/stopgracefully', 'StopGracefully', [], 'Unable to stop the playlist gracefully.'],
  ['Stop After Loop', '/api/playlists/stopgracefullyafterloop', 'StopGracefullyAfterLoop', [], 'Unable to stop the playlist after this loop.'],
  ['Start Next Scheduled Item', '/api/command', 'StartNextScheduledItemNow', [], 'Failed to start next scheduled item.'],
] as const) {
  test(`${what} that did not reach the player says so`, async ({ page }) => {
    await press(page, path, call, [...args]);
    await expect(page.locator('.jGrowl-notification', { hasText: said })).toBeVisible();
  });
}

for (const [what, path, call, args, said] of [
  ['Play in the File Manager', '/api/command', 'PlayPlaylist', ['fpp-tests-none'], 'Unable to start Playlist'],
  ['Pause', '/api/sequence/current/togglePause', 'ToggleSequencePause', [], 'Failed to Pause / Resume'],
  ['the volume', '/api/system/volume', 'SetVolume', [33], 'Failed to set volume to 33'],
  ['Shutdown', '/api/system/shutdown', 'ShutdownFPP', [], 'Shutdown Command failed'],
] as const) {
  test(`${what} that did not reach the player says so in a dialog`, async ({ page }) => {
    await press(page, path, call, [...args]);
    await expect(page.locator('.modal.show')).toContainText(said);
    await expect(page.locator('.jGrowl-notification', { hasText: /Playlist Started|Pause\/Resume|shutting down/ })).toHaveCount(0);
  });
}
