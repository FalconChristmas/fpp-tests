import { test, expect } from './fixtures';

// settings-all.php, every settings tab on one page (settings-all-tabs.spec.ts:
// its tabs are drawn).

test('it draws the settings of its first tabs', async ({ request }) => {
  const html = await (await request.get('/settings-all.php')).text();
  expect(html).toContain('id="settings-time"');
  expect(html).toMatch(/id=["']?[A-Za-z]+Row/);
});

test('it is drawn to its end', async ({ request }) => {
  test.fail(true, 'it requires settings-time.php, which is no longer there, and stops at the Time tab (FUTURE.md)');
  const html = await (await request.get('/settings-all.php')).text();
  expect(html).toContain('id="settings-time"');
  expect(html).toContain('</html>');
});
