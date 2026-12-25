import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';

// What a MultiSync row says about a remote in each state it can report.  The
// systems list and the status answers are the test's, as in multisync.spec.ts.

const LOCAL = '192.168.0.13';
const REMOTE = '192.168.0.21';

function system(address: string, hostname: string, uuid: string, local = 0) {
  return {
    address, hostname, local, fppMode: local ? 2 : 8, fppModeString: local ? 'player' : 'remote',
    typeId: 13, type: 'Raspberry Pi 4', model: 'Raspberry Pi 4 Model B',
    version: '10.x-master-1-gaaa1111bb', majorVersion: 10, minorVersion: 0, uuid,
    channelRanges: '', multiSyncCapable: 1, multisync: false,
    lastSeen: 1780749445, lastSeenStr: '2026-06-06 07:37:25', HostDescription: '',
  };
}

const status = (status_name: string, extra: Record<string, unknown> = {}) => ({
  status_name, mode_name: 'remote', mode: 8, warnings: [], wifi: [], interfaces: [],
  current_playlist: { playlist: '', type: '', index: '0', count: '0' },
  advancedView: { Platform: 'Raspberry Pi', Version: '10.x-master-1-gaaa1111bb', Branch: 'master',
    LocalGitVersion: 'aaa1111', RemoteGitVersion: 'aaa1111', IPs: [REMOTE], Utilization: { CPU: 12, Memory: 34 } },
  ...extra,
});

async function open(page: Page, answer: (url: string) => unknown) {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.route('**/api/proxies', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/fppd/multiSyncSystems', (route) => route.fulfill({
    json: { systems: [system(LOCAL, 'FPPTESTLOCAL', 'M1-fpptests-local', 1), system(REMOTE, 'fpptests-remote', 'M1-fpptests-remote')] } }));
  await page.route('**/api/system/status?**', (route) => route.fulfill({ json: { [REMOTE]: answer(route.request().url()) } as object }));
  await page.route('**/api/git/branches', (route) => route.fulfill({ json: ['master'] }));
  await page.route('**/api/files/uploads', (route) => route.fulfill({ json: { files: [] } }));
  await page.goto('/multisync.php');
  await expect(page.locator('#fppSystems tr.systemRow')).toHaveCount(2, { timeout: 15_000 });
  const polled = page.waitForResponse((r) => r.url().includes('/api/system/status'));
  await page.locator('#refreshStatsButton').click();
  await polled;
  return page.locator('#fppSystems tr.systemRow', { hasText: 'fpptests-remote' });
}

for (const [name, text] of [
  ['paused', /Paused/],
  ['stopping gracefully', /Stopping Gracefully(?! After Loop)/],
  ['stopping gracefully after loop', /Stopping Gracefully After Loop/],
] as const) {
  test(`a remote that is "${name}" says so in its row`, async ({ page }) => {
    // Regression: fa53051b0 (a few missing statuses).
    const row = await open(page, () => status(name));
    await expect(row).toContainText(text, { timeout: 15_000 });
  });
}

test('a remote that cannot be reached says so and its row is not filled with other cells', async ({ page }) => {
  // Regression: 2a4a25598.
  const row = await open(page, () => status('unreachable', { fppd: 'unknown', status: 'stopped', advancedView: undefined }));
  await expect(row).toContainText(/unreachable/i, { timeout: 15_000 });
});

test('a remote whose status answer is empty is skipped without breaking the table', async ({ page }) => {
  // Regression: 5171676b5.
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const row = await open(page, () => null);
  await expect(row).toBeVisible();
  // One more poll, watched to the end: the page keeps each answer as
  // systemStatusCache and handles it in the same turn.
  await page.evaluate(() => { (window as any).systemStatusCache = {}; });
  await page.locator('#refreshStatsButton').click();
  await page.waitForFunction((ip) => ip in (window as any).systemStatusCache, REMOTE);
  expect(errors).toEqual([]);
  await expect(page.locator('#fppSystems tr.systemRow')).toHaveCount(2);
});

test("a remote's mode cell follows its status when it changes between refreshes", async ({ page }) => {
  // Regression: f9d225def.  A refresh updated the status and versions but
  // left the mode cell as the discovery list first had it.
  let mode = 8;
  const row = await open(page, () => status('idle', { mode, mode_name: mode === 8 ? 'remote' : 'player' }));
  await expect(row).toContainText('Remote');
  mode = 2;
  const polled = page.waitForResponse((r) => r.url().includes('/api/system/status'));
  await page.locator('#refreshStatsButton').click();
  await polled;
  await expect(row).toContainText('Player', { timeout: 15_000 });
});

// What a remote is playing, by what its status says it has open: a sequence
// names the row, media alone does when there is none.
const SEQ = 'fpptests-carol.fseq';
const SONG = 'fpptests-carol.mp3';
for (const [what, answer, text] of [
  ['a song without a sequence', { status_name: 'playing', current_song: SONG, time_elapsed: '01:02' }, `Playing Media:${SONG}01:02`],
  ['a sequence and its song, paused', { status_name: 'paused', current_sequence: SEQ, current_song: SONG, time_elapsed: '01:03' }, `Paused Sequence:${SEQ} 01:03`],
  ['a song, paused', { status_name: 'paused', current_song: SONG, time_elapsed: '01:04' }, `Paused Media:${SONG}01:04`],
  ['media outside a playlist', { status_name: 'playing media', mode_name: 'player', mode: 2, current_song: SONG, time_elapsed: '01:05' }, `Playing Media:${SONG}01:05`],
  ['a sequence outside a playlist', { status_name: 'playing media', mode_name: 'player', mode: 2, current_sequence: SEQ, time_elapsed: '01:06' }, `Playing Sequence:${SEQ}01:06`],
  ['background audio', { status_name: 'playing background', mode_name: 'player', mode: 2, current_song: SONG, time_elapsed: '00:00' }, `Background Audio:${SONG}`],
  ['a song from its master', { status_name: 'idle', media_filename: SONG, time_elapsed: '01:07' }, `Syncing:${SONG}01:07`],
  ['nothing, with fppd stopped', { status_name: 'stopped' }, 'Stopped'],
  ['nothing it will tell without a password', { status_name: 'password' }, 'Protected'],
] as [string, Record<string, unknown>, string][]) {
  test(`a remote playing ${what} says so in its row`, async ({ page }) => {
    const row = await open(page, () => status(answer.status_name as string, answer));
    // The Status and Elapsed cells together.
    const cells = () => row.evaluate((tr) => {
      const head = [...document.querySelectorAll('#fppSystemsTable thead th')].map((th) => th.getAttribute('data-field'));
      return ['status', 'elapsed'].map((f) => tr.children[head.indexOf(f)].textContent!.trim()).join(' ').replace(/ (?=\d\d:)/, '').trim();
    });
    await expect.poll(cells, { timeout: 15_000 }).toBe(text.replace(/ (?=\d\d:)/, ''));
  });
}

test('a remote being updated while it plays keeps saying what it plays', async ({ page }) => {
  const updateActivity = { inProgress: true, kind: 'FPP Update', stage: 'Compiling' };
  let playing = true;
  const row = await open(page, () => status(playing ? 'playing' : 'idle', { updateActivity, ...(playing ? { current_sequence: SEQ, time_elapsed: '00:09' } : {}) }));
  await expect(row).toContainText(`Playing Sequence:${SEQ}`, { timeout: 15_000 });
  await expect(row.locator('.msUpdateLogLink')).toHaveText(/FPP Update: Compiling/);

  playing = false;
  await page.locator('#refreshStatsButton').click();
  await expect(row.locator('.msUpdateLogLink')).toHaveText(/Upgrading/);
  await expect(row).toContainText('FPP Update: Compiling');

  // Its log, while the remote's web server restarts: it says it is waiting,
  // and goes on once there is an answer.
  let back = false;
  await page.route('**/api/remoteAction?**action=updateLog**', (r) => back
    ? r.fulfill({ json: { inProgress: false, failed: true, kind: 'FPP Update', logTail: 'fpp-tests last line' } })
    : r.fulfill({ status: 502, body: '' }));
  await row.locator('.msUpdateLogLink').click();
  const dialog = page.locator('#msRemoteUpdateLog');
  await expect(dialog.locator('.modal-title')).toHaveText(/waiting for the device to respond/);
  back = true;
  await expect(dialog.locator('.modal-title')).toHaveText(/^FPP Update on .* — Failed$/, { timeout: 10_000 });
  await expect(page.locator('#msRemoteUpdateLogText')).toHaveValue('fpp-tests last line');
  await dialog.getByRole('button', { name: 'Close' }).last().click();
  await expect(dialog).toBeHidden();
});
