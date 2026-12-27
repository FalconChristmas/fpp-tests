import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';

// The ways fpp.js sends requests, and shows a stream, for its own pages and for
// plugins: $.put and $.delete, Post/Put/Delete, and StreamURL().
// stream-url-*.spec.ts have the stream shown as text.

declare const $: any;

async function open(page: Page) {
  await page.goto('/about.php');
  await page.waitForFunction(() => document.readyState === 'complete');
}
const URL_ = 'api/fpp-tests-nothing';

test('$.put and $.delete send what they are given and call back, as $.post does', async ({ page }) => {
  await open(page);
  const sent: string[] = [];
  await page.route(`**/${URL_}`, (route) => {
    const r = route.request();
    sent.push(`${r.method()} ${r.postData() ?? ''}`);
    return route.fulfill({ json: { got: r.method() } });
  });
  for (const m of ['put', 'delete']) {
    const got = await page.evaluate(([m, url]) => new Promise<unknown[]>((resolve) => {
      const out: unknown[] = [];
      $[m](url, 'text', (a: any) => {
        out.push(a.got);
        $[m](url, { a: 1 }, (b: any) => {
          out.push(b.got);
          // No data: the callback in its place.
          $[m](url, (c: any) => { out.push(c.got); resolve(out); });
        }, 'application/x-www-form-urlencoded');
      });
    }), [m, URL_]);
    const M = m.toUpperCase();
    expect(got).toEqual([M, M, M]);
    expect(sent.splice(0)).toEqual([`${M} "text"`, `${M} a=1`, `${M} `]);
  }
});

test('Post, Put and Delete give the answer, and say when they get none unless told not to', async ({ page }) => {
  await open(page);
  let status = 200;
  await page.route(`**/${URL_}`, (route) => route.fulfill({ status, json: { got: route.request().method() } }));
  const call = (silent: boolean) => page.evaluate(([url, silent]) => ['Post', 'Put', 'Delete']
    .map((f) => (window as any)[f](url, false, '{}', silent)), [URL_, silent] as const);
  expect(await call(false)).toEqual([{ got: 'POST' }, { got: 'PUT' }, { got: 'DELETE' }]);
  const said = page.locator('.jGrowl-notification.alert', { hasText: URL_ });
  status = 500;
  expect(await call(true)).toEqual([{}, {}, {}]);
  await expect(said).toHaveCount(0);
  expect(await call(false)).toEqual([{}, {}, {}]);
  await expect(said).toHaveText([/Error with POST to/, /Error with PUT to/, /Error with DELETE to/]);
});

test('a stream asked for as HTML is shown as HTML, and one refused shows the reason as text', async ({ page }) => {
  await open(page);
  await page.evaluate(() => { $('<div><div id="fppTestsOut"></div></div>').appendTo('body'); });
  const out = page.locator('#fppTestsOut');
  const stream = (raw: boolean) => page.evaluate(([url, raw]) => new Promise<string>((resolve) => {
    const w = window as any;
    w.fppTestsDone = () => resolve('done');
    w.fppTestsFailed = () => resolve('failed');
    w.StreamURL(url, 'fppTestsOut', 'fppTestsDone', 'fppTestsFailed', 'GET', null, null, true, raw);
  }), [URL_, raw] as const);

  let answer = { status: 200, body: '<b>fpp-tests</b> line\n' };
  await page.route((u) => u.pathname === `/${URL_}`, (route) => route.fulfill({ contentType: 'text/plain', ...answer }));
  expect(await stream(true)).toBe('done');
  await expect(out.locator('b')).toHaveText('fpp-tests');

  // An empty refusal, then one whose text no progress event has shown.
  await out.evaluate((e) => { e.innerHTML = ''; });
  answer = { status: 409, body: 'An update is <b>running</b>\nTry later\n' };
  expect(await stream(false)).toBe('failed');
  await expect(out).toContainText('An update is <b>running</b>');
  await expect(out).toContainText('Try later');
  await expect(out.locator('b')).toHaveCount(0);
  expect((await out.innerText()).match(/Try later/g)).toHaveLength(1);
});
