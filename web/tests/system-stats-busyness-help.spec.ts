import { test, expect } from './fixtures';

// The System Health page's System Busyness card has a help popover with
// the load averages that count as busy for this player's CPU cores.  Before
// fpp bfe750bca ("fix(www): status page help showed 0 CPU cores") it read
// $cores, a variable left behind by a rename: it logged "Undefined variable
// $cores" on every load, and the help said the system was "a highway with 0
// lanes", with both thresholds 0.00 (seen in a Pi 5 diagnostic report).

test('the busyness help counts the CPU cores and sets the thresholds from them', async ({ request }) => {
  const r = await request.get('/system-stats.php');
  expect(r.ok()).toBe(true);
  const html = await r.text();
  const lanes = html.match(/highway with\s+(\d+)\s+lanes/);
  expect(lanes, 'no busyness help on the page').not.toBeNull();
  const cores = Number(lanes![1]);
  expect(cores, 'the help counts 0 CPU cores').toBeGreaterThan(0);
  // The thresholds are 70% and 90% of the cores.
  expect(html).toContain(`below ${(cores * 0.7).toFixed(2)}`);
  expect(html).toContain(`above ${(cores * 0.9).toFixed(2)}`);
});

test('the busyness bars follow the load average the page polls', async ({ page }) => {
  // Regression: fpp 6e978c57e.  The bars were filled from the load average
  // PHP wrote into the page when it was served, so the 5 s refresh redrew
  // the same numbers for as long as the page stayed open.  The load now
  // comes with the CPU gauge's poll; here that poll answers a load no idle
  // test player has.
  await page.route('**/system-stats.php?cpu=1', async (route) => {
    const real = await route.fetch();
    const body = await real.json();
    await route.fulfill({ response: real, json: { ...body, load: [7.77, 5.55, 3.33] } });
  });
  await page.goto('/system-stats.php');
  await expect(page.locator('#load-1min-value'), 'the 1 minute load is the one served with the page').toHaveText('7.77', { timeout: 15_000 });
  await expect(page.locator('#load-5min-value')).toHaveText('5.55');
  await expect(page.locator('#load-15min-value')).toHaveText('3.33');
});
