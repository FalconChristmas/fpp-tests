import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import {
  PROXY_CONF, apacheSystemctl, clearProxies, noLeases, openProxies, realSystemctl,
} from './proxy-controller';

// A proxy's description: saved with its host through the proxies API, kept
// in the proxy file as a "# D:" line above the host's rewrite rules, listed
// back by the API, and shown in the Proxies page's Description column.

test.skip(!container, 'writes the proxy file inside the run-web.sh container');

const HOST = '192.0.2.50';
// The "# D:" line heads the host's block: its WebSocket rules (fpp
// 55bed7563) come first, then its own ^host$ rule.
const reEsc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const DESC = 'fpp-tests Mega Tree';

test.afterAll(() => {
  noLeases();
  realSystemctl();
  clearProxies();
});
test.beforeEach(() => {
  noLeases();
  clearProxies();
  apacheSystemctl();
});

test('a proxy keeps its description in the API, the proxy file and the page', async ({ page, request }) => {
  // Regression: 04741805f ("Updated Proxy API to support Descriptions,
  // switch proxy UI to use API").  The API took and returned bare host
  // names; the page kept the descriptions to itself.
  // Also 5bf8483fa ("Add a description for each proxy"): the "# D:" line
  // that keeps a description in the proxy file.
  const r = await request.post('/api/proxies', { data: [{ host: HOST, description: DESC }] });
  expect(r.ok()).toBe(true);
  expect(inPlayer('cat', PROXY_CONF)).toMatch(
    new RegExp(`# D:${reEsc(DESC)}\n(?:Rewrite[^\n]*\n)*?RewriteRule \\^${reEsc(HOST)}\\$ `));
  const list = await (await request.get('/api/proxies')).json();
  expect(list).toMatchObject([{ host: HOST, description: DESC }]);

  await openProxies(page);
  await expect(page.locator('#proxyTable .proxyRow .ipaddress')).toHaveValue(HOST, { timeout: 15_000 });
  await expect(page.locator('#proxyTable .proxyRow .description')).toHaveValue(DESC);
});
