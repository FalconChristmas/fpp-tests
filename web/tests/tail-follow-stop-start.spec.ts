import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container, inPlayer } from './container';

// The Tail Follow dialog's Stop/Start button, what it says when the stream
// ends, and its limit (TailFollowFile() and startTailFollowStream() in
// fpp.js).  A user watching fppd's log during a show has only the dialog to
// say whether it is still following: one that stopped without a word looks
// like a player with nothing wrong.
// (tail-follow-dialog.spec.ts: opening, reopening and scrolling.)

test.skip(!container, 'writes a log inside the run-web.sh container');

const NAME = 'fpp-tests-stop-start.log';
const LOG = `/home/fpp/media/logs/${NAME}`;
const isStream = (u: URL) => u.pathname === `/api/file/Logs/tailfollow/${NAME}`;

test.beforeEach(async ({ page }) => {
  inPlayer('sh', '-c', `echo 'fpp-tests first line' > ${LOG}`);
  await page.addInitScript(() => {
    const w = window as any;
    w.__fppTestsSources = [];
    const Real = window.EventSource;
    w.EventSource = function (url: string, init?: EventSourceInit) {
      const es = new Real(url, init);
      w.__fppTestsSources.push(es);
      return es;
    } as any;
    w.EventSource.prototype = Real.prototype;
  });
});
test.afterEach(() => {
  inPlayer('rm', '-f', LOG);
});

async function open(page: Page) {
  await page.goto('/filemanager.php#tab-logs');
  await page.locator('#tab-logs-tab').click();
  await page.locator('#tblLogs tbody tr').filter({ has: page.locator('td', { hasText: /^fpp-tests-stop-start\.log$/ }) }).click();
  await page.locator('#tab-logs input[value="Tail Follow"]').click();
  const dialog = page.locator('#tailFollowDialog');
  return { text: dialog.locator('#tailFollowText'), button: dialog.locator('#tailFollowStopButton') };
}
// EventSource.readyState of every stream opened: 1 open, 2 closed.
const states = (page: Page) => page.evaluate(() => (window as any).__fppTestsSources.map((s: EventSource) => s.readyState));

test('Stop closes the stream and says so, and Start follows the log again', async ({ page }) => {
  const { text, button } = await open(page);
  await expect(text).toContainText('fpp-tests first line', { timeout: 15_000 });
  await expect(button).toHaveText('Stop');
  expect(await states(page)).toEqual([1]);

  await button.click();
  await expect(text).toContainText('--- Streaming stopped ---');
  await expect(button).toHaveText('Start');
  expect(await states(page)).toEqual([2]);
  inPlayer('sh', '-c', `echo 'fpp-tests while stopped' >> ${LOG}`);

  await button.click();
  await expect(text).toContainText('--- Restarting stream ---');
  await expect(button).toHaveText('Stop');
  await expect(text, 'the end of the log, as it is now').toContainText('fpp-tests while stopped', { timeout: 15_000 });
  // It is following, not only shown again.
  inPlayer('sh', '-c', `echo 'fpp-tests after start' >> ${LOG}`);
  await expect(text).toContainText('fpp-tests after start', { timeout: 15_000 });
  expect(await states(page)).toEqual([2, 1]);
});

test('a stream that ends says so and offers Start, which picks the log up again', async ({ page }) => {
  // The player's end of it: a restart, or the web server closing a stream
  // that has been open too long.
  await page.route(isStream, (route) => route.fulfill({
    status: 200, contentType: 'text/event-stream', body: 'data: fpp-tests then nothing\n\n' }));
  const { text, button } = await open(page);
  await expect(text).toContainText('fpp-tests then nothing', { timeout: 15_000 });
  await expect(text).toContainText('--- Connection error or stream ended ---');
  await expect(button).toHaveText('Start');
  expect(await states(page), 'closed, not left retrying').toEqual([2]);

  await page.unroute(isStream);
  await button.click();
  await expect(text).toContainText('fpp-tests first line', { timeout: 15_000 });
  await expect(button).toHaveText('Stop');
});

test('past the limit the oldest lines go, the dialog says so, and the newest are kept', async ({ page }) => {
  let body = '';
  for (let i = 1; i <= 1100; i++) body += `data: fpp-tests line ${i}.\n\n`;
  await page.route(isStream, (route) => route.fulfill({ status: 200, contentType: 'text/event-stream', body }));
  const { text } = await open(page);
  await expect(text).toContainText('fpp-tests line 1100.', { timeout: 30_000 });
  await expect(text).toContainText('... (older content trimmed) ...');
  const shown = (await text.textContent())!;
  expect(shown, 'the oldest').not.toContain('fpp-tests line 1.');
  // Nearly all of the last 1000 are there, one after the other.
  const kept = [...shown.matchAll(/fpp-tests line (\d+)\./g)].map((m) => Number(m[1]));
  expect(kept.length).toBeGreaterThan(900);
  expect(kept).toEqual(Array.from({ length: kept.length }, (_, i) => 1100 - kept.length + 1 + i));
});
