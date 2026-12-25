import { test, expect } from './fixtures';

// The header's plugin-update icon while the player is still checking its
// plugins (checkForPluginUpdates() in fpp.js): the page asks again until the
// check is done, so an update it finds is shown without a reload.  The
// answers are the test's, in the shape of GET /api/plugin/updateStatus.
// (plugin-updates.spec.ts: a real check of a real plugin.)

const answer = (over: Record<string, unknown>) => ({
  status: 'OK', updatesAvailable: false, plugins: [], unchecked: [], errors: {}, installed: 3, checked: true,
  lastCheck: Math.floor(Date.now() / 1000), stale: false, ...over,
});
const RUNNING = answer({ sweep: { finishedAt: 0, result: 'in-progress', message: '', trigger: 'fpp-tests', done: 1, total: 3 } });
const DONE = answer({
  updatesAvailable: true, plugins: ['fpp-tests-one', 'fpp-tests-two'], unchecked: ['fpp-tests-three'],
  sweep: { finishedAt: Math.floor(Date.now() / 1000), result: 'ok', message: '', trigger: 'fpp-tests', done: 3, total: 3 },
});

test('an update found by a check that was still running shows without a reload, through a failed read', async ({ page }) => {
  let asked = 0;
  await page.route('**/api/plugin/updateStatus', (route) => {
    asked++;
    if (asked === 1) return route.fulfill({ json: RUNNING });
    // Busy for a moment: one read lost is not the end of the check.
    if (asked === 2) return route.fulfill({ status: 503, body: 'fpp-tests' });
    return route.fulfill({ json: DONE });
  });
  await page.goto('/index.php');
  const icon = page.locator('#navbarPluginUpdateAvail');
  await expect.poll(() => asked, { timeout: 15_000 }).toBe(1);
  await expect(icon).toBeHidden();
  // Asked every three seconds.
  await expect(icon).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('#navbarPluginUpdateAvailIcon')).toHaveAttribute('title',
    'Plugin updates available: fpp-tests-one, fpp-tests-two (1 could not be checked) - checked just now');
  expect(asked).toBe(3);
});
