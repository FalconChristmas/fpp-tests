import { appendFileSync } from 'fs';
import path from 'path';
import { test as base } from '@playwright/test';
import type { BrowserContext, Page, Request, Response, Route } from '@playwright/test';
import { coveringContext, startCoverage } from './www-coverage';
import { container, inPlayer } from './container';
import { HOW_TO_SILENCE, multiSyncSendsTo, turnMultiSyncOff } from './real-network';

// Chrome here runs on the host, beside the containers. A container or Docker
// network coming or going can make it drop requests in flight, and the page
// then "loads" without fpp.js or bootstrap, or with a save it makes on load
// lost, so the test fails on something unrelated. Only this error is retried:
// a page whose script is really missing still fails.
//
// What the page threw while loading reaches the test's listeners when the load
// is kept, so a test's own list of page errors has none from a load thrown away.
export const NETWORK_CHANGED = 'net::ERR_NETWORK_CHANGED';
const GOTO_ATTEMPTS = 4;

export function retryGotoOnNetworkChange(page: Page, errorText = NETWORK_CHANGED) {
  let held: (() => void)[] | null = null;
  const wrappers = new Map<unknown, (e: Error) => void>();
  const on = page.on.bind(page) as (event: string, listener: any) => Page;
  const off = page.off.bind(page) as (event: string, listener: any) => Page;
  (page as any).on = (event: string, listener: any) => {
    if (event !== 'pageerror') return on(event, listener);
    const wrapper = (e: Error) => { if (held) held.push(() => listener(e)); else listener(e); };
    wrappers.set(listener, wrapper);
    return on(event, wrapper);
  };
  (page as any).off = (event: string, listener: any) =>
    off(event, event === 'pageerror' ? wrappers.get(listener) ?? listener : listener);

  const goto = page.goto.bind(page);
  page.goto = async (url, options) => {
    for (let attempt = 1; ; attempt++) {
      let dropped = false;
      const onFailed = (r: Request) => {
        if (r.failure()?.errorText === errorText) dropped = true;
      };
      held = [];
      let again = false;
      page.on('requestfailed', onFailed);
      try {
        const response = await goto(url, options);
        again = dropped && attempt < GOTO_ATTEMPTS;
        if (!again) return response;
      } catch (e) {
        again = String(e).includes(errorText) && attempt < GOTO_ATTEMPTS;
        if (!again) throw e;
      } finally {
        page.off('requestfailed', onFailed);
        // Off the lost page first: it can still throw, and that is not the
        // next load's either.
        if (again) await goto('about:blank').catch(() => {});
        const thrown = held;
        held = null;
        if (!again) thrown.forEach((deliver) => deliver());
      }
    }
  };
}

// Requests a test's own route.fulfill() answered with an error status: the
// test asked for that failure, so it is not one of the player's.  A fulfill
// that passes the player's response on ({ response }, no status of its own)
// keeps the player's status, and counts.
const stubbedFailures = new WeakSet<Request>();
type RouteHandler = (route: Route, request: Request) => unknown;
function markStubbedFailures(target: Page | BrowserContext) {
  const route = target.route.bind(target) as (url: any, handler: RouteHandler, options?: any) => Promise<void>;
  (target as any).route = (url: any, handler: RouteHandler, options?: any) => route(url, (r: Route, req: Request) => {
    const fulfill = r.fulfill.bind(r);
    r.fulfill = (o?: Parameters<Route['fulfill']>[0]) => {
      if (o?.status !== undefined && o.status >= 400) stubbedFailures.add(req);
      return fulfill(o);
    };
    return handler(r, req);
  }, options);
}

// Every test fails if the page threw an uncaught exception (`pageerror`), e.g. a
// ReferenceError in a click handler (fpp #3209), whether or not the test looked
// for it. A test that expects one opts out with test.use({ allowPageErrors: true })
// (a file, or a describe block), saying why. A page that lost a script (no
// response, e.g. a dropped connection under load) throws for want of it, not
// for a fault in FPP, so then the errors are noted on the test, not thrown.
//
// Every test also fails if one of the player's own responses to the page was
// an error (4xx/5xx) that the test did not ask for with a route of its own: a
// save the page reports as done while its request failed, a missing script or
// image, a PHP fatal behind an XHR.  A test that expects one opts out with
// test.use({ allowFailedRequests: [/\/api\/thing/] }) (patterns matched against
// "METHOD /path?query 500"), or true for all, saying why.
// Reads a page makes on purpose for a config that may not have been saved,
// and handles a 404 as "nothing saved yet" (e.g. co-other.php GetChannelOutputs,
// channelinputs.php, outputs.js getUniverses, scheduler.php LoadUserHolidays,
// gpio.php loadGPIOConfig, recurringtasks.php LoadTasks, RunCommandDialog in
// fpp.js, the Virtual Display's background), and plugins.php's icons for listed plugins, which the player
// fetches from the plugin's own site and the test container cannot reach.
// None is a fault on a fresh player, so no test has to opt out of them.
const BY_DESIGN = [
  /^GET \/api\/channel\/output\/(co-[\w-]+|universeOutputs|universeInputs|dmxInputs)(\?\S*)? 404$/,
  /^GET \/api\/configfile\/(user-holidays|gpio|recurringtasks|instantCommand)\.json(\?\S*)? 404$/,
  /^GET \/api\/plugin\/[^/]+\/icon(\?\S*)? 404$/,
  // virtualdisplaybody.php tries the background a user may have uploaded.
  /^GET \/api\/file\/Images\/virtualdisplaybackground\.jpg 404$/,
];

// What the player tried to send past its Docker networks while a test ran:
// a MultiSync packet, an output's data, a command or a request to an address
// that is on a developer's own network somewhere -- or on a show's.
// scripts/net_guard.py sent it nowhere, so the test ran as on a network with
// nothing at that address, and it is listed: on the test (an annotation) and
// in off-network.txt beside the run's results.  New tests should not add to
// it: an address that must answer nothing belongs to the documentation ranges
// (192.0.2.0/24, 198.51.100.0/24, 203.0.113.0/24), which the guard does not
// list; one that must answer is a stand-in on the player's network
// (standin-http.ts).  Something sent between two tests is charged to the
// second.  Only with run-web.sh's container: elsewhere nothing is guarded.
function takeOffNetwork(): string[] {
  return inPlayer('python3', '/tests/scripts/net_guard.py', 'take').split('\n').filter((l) => l.trim());
}

export const test = base.extend<{ allowPageErrors: boolean; allowFailedRequests: boolean | RegExp[]; offNetworkGuard: void }>({
  allowPageErrors: [false, { option: true }],
  allowFailedRequests: [false, { option: true }],
  offNetworkGuard: [async ({ baseURL }, use, testInfo) => {
    if (!container) {
      // No guard on a real player's network (tests/real-network.ts): the run
      // started with MultiSync sending nowhere, and a test that turns it on
      // is stopped there -- it is turned off again and the test fails.
      await use();
      const base = (baseURL ?? '').replace(/\/$/, '');
      const on = await multiSyncSendsTo(base);
      if (on.length) {
        await turnMultiSyncOff(base);
        throw new Error(`this test turned MultiSync on (${on.join(', ')}) on a player on a real network; it is off again. ` +
          `Skip it without run-web.sh's container (test.skip(!container, ...)). ${HOW_TO_SILENCE}`);
      }
      return;
    }
    takeOffNetwork(); // what came before this test is not its doing
    await use();
    const stopped = takeOffNetwork();
    if (stopped.length) {
      testInfo.annotations.push({ type: 'sent off its network (stopped by net_guard.py)', description: stopped.join('\n') });
      const where = path.join(testInfo.project.outputDir, '..', 'off-network.txt');
      appendFileSync(where, stopped.map((l) => `${testInfo.titlePath.slice(1).join(' > ')}\t${l}\n`).join(''));
    }
  }, { auto: true }],
  context: async ({ context }, use) => {
    markStubbedFailures(context);
    await coveringContext(context, use);
  },
  page: async ({ page, request, allowPageErrors, allowFailedRequests, baseURL }, use, testInfo) => {
    markStubbedFailures(page);
    const origin = new URL(baseURL ?? 'http://127.0.0.1').origin;
    const failedRequests: Promise<string>[] = [];
    page.on('response', (r: Response) => {
      const req = r.request();
      if (r.status() < 400 || stubbedFailures.has(req)) return;
      const url = new URL(r.url());
      if (url.origin !== origin) return;
      const line = `${req.method()} ${url.pathname}${url.search} ${r.status()}`;
      if (BY_DESIGN.some((p) => p.test(line))) return;
      if (Array.isArray(allowFailedRequests) && allowFailedRequests.some((p) => p.test(line))) return;
      failedRequests.push(r.text().then((t) => `${line}: ${t.replace(/\s+/g, ' ').slice(0, 200)}`, () => line));
    });
    await startCoverage(page);
    retryGotoOnNetworkChange(page);
    const pageErrors: string[] = [];
    page.on('pageerror', (e) => pageErrors.push(e.stack || String(e)));
    const lostScripts: string[] = [];
    page.on('requestfailed', (r) => { if (r.resourceType() === 'script') lostScripts.push(r.url()); });
    // Setup, not what any test checks: a connection Apache drops before
    // answering ("socket hang up", once in a week of nightlies, nightly
    // 46830934687) is tried again.
    for (let attempt = 1; ; attempt++) {
      try {
        await request.put('/api/settings/themeOverride', { data: '' });
        break;
      } catch (e) {
        if (attempt >= 3 || !/socket hang up|ECONNRESET/.test(String(e))) throw e;
      }
    }
    await use(page);
    // A page that polls (status, warnings) can have a routed request in
    // flight when the test ends; its handler's route.fetch() then throws
    // "Target page, context or browser has been closed", which fails a test
    // that had passed. Drop the routes first, ignoring any still running.
    // Turning interception off while a request is being intercepted can
    // hang for good (about 1 run in 400 of overlay-models-page-save, whose
    // tests end on a save with the restart-flag PUT just going out), so it
    // gets 5 s; the page closes with its context all the same.
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      page.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {}),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, 5_000); }),
    ]);
    clearTimeout(timer);
    if (pageErrors.length && !allowPageErrors) {
      const report = `${pageErrors.length} uncaught page error(s):\n${pageErrors.join('\n---\n')}`;
      if (!lostScripts.length) throw new Error(report);
      testInfo.annotations.push({ type: 'page errors after lost scripts',
        description: `${report}\nscripts with no response:\n${lostScripts.join('\n')}` });
    }
    if (failedRequests.length && allowFailedRequests !== true) {
      const lines = await Promise.all(failedRequests);
      throw new Error(`${lines.length} failed request(s) to the player that the test did not ask for:\n${lines.join('\n')}`);
    }
  },
});

export { expect } from '@playwright/test';
