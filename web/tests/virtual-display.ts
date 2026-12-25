import { expect } from '@playwright/test';
import type { Page } from '@playwright/test';

// The Virtual Display pages' event stream, answered by the test instead of
// fppd: each EventSource the page opens is a stand-in that opens at once and
// carries only what sendFrame() puts in it.  (The real stream, from fppd to
// the page, is virtualdisplay-proxied-stream.spec.ts.)

export const MAP = '/home/fpp/media/config/virtualdisplaymap';
export const OTHER_OUTPUTS = '/home/fpp/media/config/co-other.json';

export async function fakeStreams(page: Page) {
  await page.addInitScript(() => {
    const w = window as any;
    w.fppTestsStreams = [];
    // A plain function: what the compiler makes of a class may not stand alone.
    const Fake: any = function (this: any, url: string) {
      this.url = url;
      this.readyState = 0;
      this.addEventListener = () => {};
      this.close = () => { this.readyState = 2; };
      w.fppTestsStreams.push(this);
      setTimeout(() => { if (this.readyState === 0) { this.readyState = 1; this.onopen?.({}); } }, 0);
    };
    Object.assign(Fake, { CONNECTING: 0, OPEN: 1, CLOSED: 2 });
    w.EventSource = Fake;
  });
}

// Each stream the page has opened: 1 open, 2 closed.
export const streamStates = (page: Page): Promise<number[]> =>
  page.evaluate(() => (window as any).fppTestsStreams.map((s: any) => s.readyState));

// The page is listening: its newest stream is open.
export const streamOpen = (page: Page) =>
  expect.poll(async () => (await streamStates(page)).at(-1), { timeout: 15_000 }).toBe(1);

// Frames as fppd sends them, all in one go, on the newest stream.
export const sendFrames = (page: Page, ...frames: string[]) => page.evaluate((fs) => {
  const s = (window as any).fppTestsStreams.at(-1);
  for (const data of fs) s.onmessage({ data });
}, frames);

// What a browser tells a page whose tab goes to the background, or comes back.
export const setTabHidden = (page: Page, hidden: boolean) => page.evaluate((h) => {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => h });
  document.dispatchEvent(new Event('visibilitychange'));
}, hidden);

// A pixel's place on the preview as fppd names it (HTTPVirtualDisplay.cpp):
// from the top left, in base 64, two digits a coordinate, or three when
// either needs them.
export function loc(x: number, y: number): string {
  const digits = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz+/';
  const n = x >= 4096 || y >= 4096 ? 3 : 2;
  const enc = (v: number) => Array.from({ length: n }, (_, i) => digits[(v >> (6 * (n - 1 - i))) & 63]).join('');
  return enc(x) + enc(y);
}
