import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container } from './container';
import { php } from './privacy-helpers';

// The small functions of fpp.js that pages decide with: which plugin version
// is for this FPP, whether an address typed in is one, what a size or a mode
// is called.  Each is asked with what a page can hand it.

async function open(page: Page) {
  await page.goto('/about.php');
  await page.waitForFunction(() => document.readyState === 'complete');
}
const each = (page: Page, fn: string, args: unknown[][]) => page.evaluate(
  ([fn, args]) => (args as unknown[][]).map((a) => (window as any)[fn as string](...a)), [fn, args] as const);

test('versions compare the same on the Plugin Manager as in the plugin API', async ({ page }) => {
  test.skip(!container, 'runs the PHP side inside the run-web.sh container');
  // plugins.php offers a plugin version by CompareFPPVersions(), and
  // plugin.php installs one by its PHP port of it.
  const pairs = [
    ['10.0', '9.5.3'], ['9.5.3', '10.0'], ['10.0', '10.0.0'], ['v10.1', '10.1'], ['10.1-12-gabc-dirty', '10.1'],
    ['10.2', '10.10'], ['10.x', '10.0'], ['9.9999', '9.5'], ['9.9999', '10.0'], ['2.7.1-2-dirty', '2.7.0'],
    ['9.150', '9.99'], ['10', '10.0.1'],
  ];
  await open(page);
  const js = await each(page, 'CompareFPPVersions', pairs);
  const inPhp = JSON.parse(php(`
    require_once '/opt/fpp/www/api/controllers/plugin.php';
    echo json_encode(array_map(fn($p) => ComparePluginFPPVersions($p[0], $p[1]), json_decode(stream_get_contents(STDIN), true)));`,
    JSON.stringify(pairs)));
  expect(js).toEqual(inPhp);
  expect(js).toEqual([1, -1, 0, 0, 0, -1, expect.any(Number), 1, -1, 1, 0, -1]);
  // A number, as an unquoted version in a pluginInfo.json is.
  expect(await each(page, 'CompareFPPVersions', [[10, 9.5], [9.5, '9.5']])).toEqual([1, 0]);
});

test('a proxy host is taken as a hostname or an IPv4 address, and nothing else', async ({ page }) => {
  await open(page);
  const label = 'a'.repeat(63);
  const names: [unknown, boolean][] = [
    ['fpp-tests', true], ['fpp-tests.local', true], ['fpp-tests.local.', true], [`${label}.local`, true],
    [`a${label}.local`, false], ['-fpp', false], ['fpp-', false], ['a..b', false], ['', false], ['fpp tests', false],
    ['fpp/x', false], ['<b>', false], [Array(5).fill(label).join('.'), false], [42, false],
  ];
  expect(await each(page, 'isValidHostname', names.map(([n]) => [n]))).toEqual(names.map(([, ok]) => ok));
  const ips: [string, boolean][] = [['192.0.2.1', true], ['255.255.255.255', true], ['256.0.2.1', false], ['192.0.2', false], ['', false]];
  expect(await each(page, 'isValidIpAddress', ips.map(([n]) => [n]))).toEqual(ips.map(([, ok]) => ok));
});

test('a link to another system has its port, and brackets round an IPv6 address', async ({ page }) => {
  await open(page);
  expect(await each(page, 'buildHttpURL', [
    ['192.0.2.1', '/api/x'], ['192.0.2.1', '/', 80], ['192.0.2.1', '/', '8080'], ['2001:db8::1', '/x', 8080], ['192.0.2.1', undefined, 'none'],
  ])).toEqual(['http://192.0.2.1/api/x', 'http://192.0.2.1/', 'http://192.0.2.1:8080/', 'http://[2001:db8::1]:8080/x', 'http://192.0.2.1']);
});

test('sizes, modes and JSON are shown in words a user reads', async ({ page }) => {
  await open(page);
  const k = 1024;
  expect(await each(page, 'bytesToHuman', [[100], [2 * k], [3 * k ** 2], [4 * k ** 3], [5 * k ** 4], [6000 * k ** 4]]))
    .toEqual(['100B', '2KB', '3MB', '4GB', '5TB', '6000TB']);
  expect(await each(page, 'modeToString', [[1], [2], [6], [8], [0]])).toEqual(['Bridge', 'Player', 'Master', 'Remote', 'Unknown Mode']);
  // The File Manager's and the command tester's coloured JSON: user data in it stays text.
  const json = JSON.stringify({ name: '<img src=x>', n: -1.5e3, on: true, none: null });
  const shown = await page.evaluate((j) => {
    const pre = document.createElement('pre');
    pre.innerHTML = (window as any).syntaxHighlight(j);
    return { text: pre.textContent, imgs: pre.querySelectorAll('img').length,
      spans: [...pre.querySelectorAll('span')].map((s) => `${s.className} ${s.textContent}`) };
  }, json);
  expect(shown).toEqual({ text: json, imgs: 0, spans: ['jsKey "name":', 'jsString "<img src=x>"', 'jsKey "n":', 'jsNumber -1500',
    'jsKey "on":', 'jsBoolean true', 'jsKey "none":', 'jsNull null'] });
});

test('an email address is told from what is not one', async ({ page }) => {
  // What the Cape Info page asks before it sends a voucher off.
  await open(page);
  const ok = await page.evaluate((a) => a.map((e) => !!(window as any).validateEmail(e)),
    ['alex@example.com', 'a.b-c@sub.example.org', '"a b"@example.com', 'alex@[192.0.2.1]', 'alex', 'alex@example', 'al ex@example.com', 'alex@example.com, sam@example.com']);
  expect(ok).toEqual([true, true, true, true, false, false, false, false]);
});
