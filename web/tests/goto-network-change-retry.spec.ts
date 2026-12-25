import { test, expect, retryGotoOnNetworkChange } from './fixtures';

// The fixture's retry of a page.goto that lost a script to a host network
// change. Playwright can't abort a request with ERR_NETWORK_CHANGED itself, so
// these stand in another error for it.

const STAND_IN = 'net::ERR_CONNECTION_RESET';

test('a page that lost a script to a network change is loaded again', async ({ page }) => {
  retryGotoOnNetworkChange(page, STAND_IN);
  // A test's own list of what the page threw: none of it from the first load.
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  let requests = 0;
  await page.route('**/js/fpp.js*', (route) => (++requests === 1 ? route.abort('connectionreset') : route.continue()));
  await page.goto('/outputprocessors.php');
  expect(requests, 'the second load asked for the script again').toBe(2);
  expect(await page.evaluate(() => typeof (window as any).SetupSelectableTableRow), 'fpp.js ran').toBe('function');
  expect(errors).toEqual([]);
});

test('a page that lost only a request it makes on load is loaded again', async ({ page }) => {
  retryGotoOnNetworkChange(page, STAND_IN);
  let requests = 0;
  // Held up to the end of the load by the stylesheet, as a page's images do.
  await page.route('**/css/fpp.css*', async (route) => { await new Promise((r) => setTimeout(r, 500)); await route.continue(); });
  await page.route('**/api/fpp-tests-on-load', (route) => (++requests === 1 ? route.abort('connectionreset') : route.fulfill({ json: {} })));
  await page.addInitScript(() => { fetch('/api/fpp-tests-on-load').catch(() => {}); });
  await page.goto('/outputprocessors.php');
  expect(requests).toBe(2);
});

test('a script that fails any other way is not retried', async ({ page }) => {
  retryGotoOnNetworkChange(page, STAND_IN);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  let requests = 0;
  await page.route('**/js/fpp.js*', (route) => { requests++; return route.abort('failed'); });
  await page.goto('/outputprocessors.php');
  expect(requests).toBe(1);
  expect(await page.evaluate(() => typeof (window as any).SetupSelectableTableRow)).toBe('undefined');
  expect(errors.length, 'and the test is told what the page threw').toBeGreaterThan(0);
});

test('it gives up after four loads and leaves the failure to the test', async ({ page }) => {
  retryGotoOnNetworkChange(page, STAND_IN);
  let requests = 0;
  await page.route('**/js/fpp.js*', (route) => { requests++; return route.abort('connectionreset'); });
  await page.goto('/outputprocessors.php');
  expect(requests).toBe(4);
});
