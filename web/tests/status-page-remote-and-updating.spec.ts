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

test('while FPP updates itself, fppd cannot be started from the page', async ({ page }) => {
  const tell = await open(page, { fppd: 'Not Running', status: 'stopped', status_name: 'updating' });
  // The footer's button, the same one that stops fppd.
  const button = page.locator('#btnDaemonControl');
  await expect(button).toHaveText(/Start FPPD/, { timeout: 15_000 });
  await expect(button).toBeDisabled();
  await expect(page.locator('#playerTime')).toBeHidden();
  await expect(page.locator('#warningsDiv')).not.toContainText('FPPD Daemon is not running');

  // The control: stopped with no update running, it can be.
  tell({ status_name: 'stopped' });
  await expect(button).toBeEnabled({ timeout: 15_000 });
  await expect(button).toHaveText(/Start FPPD/);
  await expect(page.locator('#warningsDiv')).toContainText('FPPD Daemon is not running');
});

test('a volume that cannot be read with fppd stopped is reported', async ({ page }) => {
  await page.route('**/api/system/volume', (route) => route.fulfill({ status: 500, json: {} }));
  await open(page, { fppd: 'Not Running', status: 'stopped', status_name: 'stopped' });
  await expect(page.locator('.modal.show')).toContainText('Failed to query Volume when FPPD stopped', { timeout: 15_000 });
});
