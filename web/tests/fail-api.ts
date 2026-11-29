import type { Page, Request, Route } from '@playwright/test';

// Faults for one of the player's API requests, and what the page sent
// because of them: for the tests of a page that loads a config and saves it
// back, where a load that failed, is still on its way, or came back as
// something other than the config must not end in a Save over the real one.
// (scheduler-save-before-load.spec.ts is the pattern these came out of.)

// Which requests: a path ('/api/schedule') is that pathname exactly, any
// query; anything else is what page.route() takes.
export type ApiMatch = string | RegExp | ((url: URL) => boolean);

// A status (500, 404, ...); 'abort', a network error; 'not-json', a 200 whose
// body is an HTML page; 'null', a 200 "null" (what a PHP json_decode of a
// damaged file is sent back as); 'hold', the player's own answer, but only
// once the test calls release().
export type ApiFault = number | 'abort' | 'not-json' | 'null' | 'hold';

export interface FailedApi {
  // Resolves once the page has made the request (the first matching one).
  hit: Promise<void>;
  // Lets the held requests through; nothing for the other faults.
  release: () => void;
}

function matcher(match: ApiMatch): string | RegExp | ((url: URL) => boolean) {
  return typeof match === 'string' && match.startsWith('/') && !/[*?{]/.test(match)
    ? (u: URL) => u.pathname === match
    : match;
}

// Every matching request of `methods` (GET unless told otherwise) gets the
// fault; every other request goes on as it would have (route.fallback()), to
// the player or to a route set up before this one.  A status or 'not-json' is
// fulfilled by the test, so fixtures.ts does not count it as the player's
// error.  Release a hold before the test ends: fixtures.ts drops the routes,
// but a request still held then is left to the page closing.
export async function failApi(page: Page, match: ApiMatch, fault: ApiFault,
  opts: { methods?: string[] } = {}): Promise<FailedApi> {
  const methods = (opts.methods ?? ['GET']).map((m) => m.toUpperCase());
  let hit!: () => void;
  const seen = new Promise<void>((r) => { hit = r; });
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  await page.route(matcher(match), async (route: Route) => {
    if (!methods.includes(route.request().method())) return route.fallback();
    hit();
    if (fault === 'hold') {
      await held;
      return route.fallback();
    }
    if (fault === 'abort') return route.abort('failed');
    if (fault === 'not-json') {
      return route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>fpp-tests: not the config</body></html>' });
    }
    if (fault === 'null') return route.fulfill({ status: 200, contentType: 'application/json', body: 'null' });
    return route.fulfill({ status: fault, contentType: 'text/plain', body: `fpp-tests: ${fault}` });
  });
  return { hit: seen, release: fault === 'hold' ? release : () => {} };
}

export interface ApiWrite { method: string; path: string; body: string }

// Every POST, PUT and DELETE the page sends from now on to `match` (a path is
// that pathname exactly, any query; or a RegExp of the whole URL, or a
// predicate), in the order sent, whether or not it got an answer.
export function recordWrites(page: Page, match: string | RegExp | ((url: URL) => boolean)): ApiWrite[] {
  const writes: ApiWrite[] = [];
  page.on('request', (r: Request) => {
    if (!['POST', 'PUT', 'DELETE'].includes(r.method())) return;
    const url = new URL(r.url());
    const ok = typeof match === 'string' ? url.pathname === match
      : match instanceof RegExp ? match.test(r.url()) : match(url);
    if (ok) writes.push({ method: r.method(), path: url.pathname, body: r.postData() ?? '' });
  });
  return writes;
}

// Returns once a request the page makes now has been sent and answered.
// Requests go out in the order they are made, so any request an action
// started before this (a Save's POST from its click handler) has been sent,
// and recorded by recordWrites(), by then: what a sleep would be guessing at.
export async function barrier(page: Page, path = 'api/fppd/version') {
  await page.evaluate(async (p) => { await fetch(p); }, path);
}

// Closes whatever dialog the page has up, with its first button, as a user
// would before going on: a forced click on a button under a dialog's backdrop
// lands on the backdrop, so a Save tested that way would never be clicked.
// A dialog on its way puts its backdrop up before it is shown, so this waits
// for each to be shown and settled, and returns once no backdrop is left.
export async function dismissDialogs(page: Page) {
  for (;;) {
    const state = await page.waitForFunction(() => {
      const shown = document.querySelectorAll('.modal.show');
      if (!shown.length) return document.querySelector('.modal-backdrop') ? false : 'none';
      const m = (window as any).bootstrap.Modal.getInstance(shown[shown.length - 1]);
      return m && m._isShown && !m._isTransitioning ? 'shown' : false;
    });
    if ((await state.jsonValue()) === 'none') return;
    const n = await page.locator('.modal.show').count();
    await page.locator('.modal.show').last().locator('.modal-footer button').first().click();
    await page.waitForFunction((c) => document.querySelectorAll('.modal.show').length < c, n);
  }
}
