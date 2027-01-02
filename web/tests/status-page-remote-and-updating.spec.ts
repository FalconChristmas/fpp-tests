import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { editEmbeddedStatus } from './embedded-status';

// The status page on a remote following its player, while FPP updates itself,
// and with fppd stopped (GetFPPStatus and parseStatus in fpp.js).  The page is
// told of each state by the test: its socket is closed, so that it polls
// api/system/status, and the copy of the status in the page is changed too.

async function open(page: Page, state: Record<string, unknown>) {
  const told = { ...state };
  await page.routeWebSocket('**/fppdws', (ws) => ws.close());
  await editEmbeddedStatus(page, (s) => Object.assign(s, told));
  await page.route('**/api/system/status**', async (route) => {
    const response = await route.fetch();
    return route.fulfill({ response, json: { ...(await response.json()), ...told } });
  });
  await page.goto('/index.php');
  // Changes what the page is told from its next poll on.
  return (next: Record<string, unknown>) => { Object.assign(told, next); };
}

test('a remote shows what it is syncing to, and that it is waiting once the player stops', async ({ page }) => {
  const tell = await open(page, {
    mode: 8, mode_name: 'remote', status: 1, status_name: 'playing',
    time_elapsed: '00:12', time_remaining: '01:30',
    sequence_filename: 'fpp-tests <i>a</i>.fseq', media_filename: 'fpp-tests <i>a</i>.mp3',
  });
  const status = page.locator('#txtRemoteStatus');
  await expect(status).toHaveText(/^Syncing to Player: Elapsed: 00:12\s+Remaining: 01:30$/, { timeout: 15_000 });
  await expect(status).toBeVisible();
  await expect(page.locator('#playerModeInfo')).toBeHidden();
  // The names come from the player's packets: shown as text.
  await expect(page.locator('#txtRemoteSeqFilename')).toHaveText('fpp-tests <i>a</i>.fseq');
  await expect(page.locator('#txtRemoteMediaFilename')).toHaveText('fpp-tests <i>a</i>.mp3');

  tell({ status: 0, status_name: 'idle', time_elapsed: '00:00', time_remaining: '00:00', sequence_filename: '', media_filename: '' });
  await expect(status).toHaveText('Waiting for MultiSync commands', { timeout: 15_000 });
  await expect(page.locator('#txtRemoteSeqFilename')).toHaveText('');
  await expect(page.locator('#txtRemoteMediaFilename')).toHaveText('');
});
