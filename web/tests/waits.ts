import { expect } from './fixtures';
import type { Page } from '@playwright/test';

// Waits that stand in for a fixed sleep when a test checks that something
// did NOT happen: they wait for proof that the page did go on working.

// Resolves once a marked request the page sends now has been seen.  Anything
// an earlier click or save sent went out before it, so it has been seen too.
export async function requestsSeen(page: Page) {
  const marker = `fpp-tests-requests-seen-${Date.now()}`;
  const seen = page.waitForRequest((r) => r.url().includes(marker));
  await page.evaluate((m) => { fetch(`api/fppd/version?${m}`).catch(() => {}); }, marker);
  await seen;
}

// Counts fppd's status pushes on /fppdws (about one a second).  Call before
// page.goto(); the returned function waits for k more pushes than it has seen.
export function statusPushes(page: Page) {
  let n = 0;
  page.on('websocket', (ws) => { if (ws.url().includes('/fppdws')) ws.on('framereceived', () => { n++; }); });
  return async (k = 2) => {
    const seen = n;
    await expect.poll(() => n, { timeout: 15_000 }).toBeGreaterThanOrEqual(seen + k);
  };
}
