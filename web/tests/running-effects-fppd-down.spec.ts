import { test, expect } from './fixtures';

// The Effects page polls api/fppd/effects once a second for the running
// effects.  When fppd isn't answering (here: the test fails the request),
// it says so once and stops polling until the page is reloaded.

test('with fppd not answering the Effects page asks once, says so, and stops', async ({ page }) => {
  // Regression: 5069c6452.  A failed request was retried at once, with no
  // delay, so the page spun at 100% CPU firing requests (and opening an
  // error dialog per failure) for as long as fppd was down.
  // fppd pushes its status about once a second: a clock the page keeps.
  let pushes = 0;
  page.on('websocket', (ws) => { if (ws.url().includes('/fppdws')) ws.on('framereceived', () => pushes++); });
  let asked = 0;
  await page.route('**/api/fppd/effects', (route) => {
    asked++;
    return route.fulfill({ status: 502, body: '' });
  });
  await page.goto('/effects.php');
  await expect.poll(() => asked, { timeout: 15_000 }).toBeGreaterThan(0);
  const dialog = page.locator('.modal.show');
  await expect(dialog).toContainText('Failed to refresh running effects, reload page to try again.');
  // Three seconds of status pushes, in which a page still polling asks again.
  const seen = pushes;
  await expect.poll(() => pushes, { timeout: 15_000 }).toBeGreaterThanOrEqual(seen + 3);
  expect(asked).toBe(1);

  // The control: a reload tries again, and with fppd back the page keeps
  // polling as before, about once a second.
  await page.unroute('**/api/fppd/effects');
  const polls: number[] = [];
  page.on('request', (r) => {
    if (r.url().endsWith('/api/fppd/effects')) polls.push(Date.now());
  });
  await page.reload();
  await expect.poll(() => polls.length, { timeout: 15_000 }).toBeGreaterThanOrEqual(4);
  // Three gaps between polls about a second apart: neither a spin nor a stop.
  const span = polls[3] - polls[0];
  expect(span, `ms for three polls: ${span}`).toBeGreaterThanOrEqual(1500);
  expect(span, `ms for three polls: ${span}`).toBeLessThanOrEqual(6000);
});
