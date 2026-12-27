import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container, inPlayer } from './container';
import { putFile } from './settings-file';
import { fseqV2 } from './fseq';

// Parts of the File Manager (js/fpp-filemanager.js, filemanager.php) with
// something unusual to show: all a sequence's header can hold, a video or
// script that cannot be read, tabs with nothing in them, a disk almost full.

test.skip(!container, 'writes files inside the run-web.sh container');

const MEDIA = '/home/fpp/media', P = 'fpp-tests-fmd';
const sh = (script: string) => inPlayer('sh', '-c', script);
test.afterEach(() => sh(`rm -f ${MEDIA}/*/${P}*`));

const row = (page: Page, table: string, name: string) => page.locator(`#tbl${table} tbody tr`).filter({ hasText: name });
async function pick(page: Page, tab: string, table: string, name: string, button: string) {
  await page.goto(`/filemanager.php?fpp-tests=${Date.now()}`);
  await page.locator(`#tab-${tab}-tab`).click();
  await row(page, table, name).click();
  await page.locator(`#tab-${tab} input[value="${button}"]`).first().click();
}

test('Sequence Info names what made the file, its compression, and everything embedded in it', async ({ page }) => {
  putFile(`${MEDIA}/sequences/${P}.fseq`, fseqV2({ stepMs: 25, channels: 512, frames: 4 }));
  const ranges = Array.from({ length: 23 }, (_, i) => ({ Start: i * 100, Length: 10 }));
  await page.route('**/api/sequence/*/meta', (r) => r.fulfill({ json: { Name: `${P}.fseq`, Version: '2.2', ID: '0', StepTime: 0, NumFrames: 4,
    MaxChannel: 2210, ChannelCount: 230, CompressionType: 1, CompressionTypeString: 'zstd', Ranges: ranges,
    variableHeaders: { sp: 'xLights <2026>', XS: '<binary data of length 2048>', FC: '<binary data of length 1>', ZZ: '<binary data of length 1>', YY: 'a<b' } } }));
  await pick(page, 'sequence', 'Sequences', `${P}.fseq`, 'Sequence Info');
  const said = (label: string) => page.locator('#SequenceViewer table tr').filter({ has: page.locator('th', { hasText: new RegExp(`^${label}\\b`) }) }).locator('td');
  await expect(said('Format')).toHaveText('FSEQ v2.2, zstd compressed');
  await expect(said('Created by')).toHaveText('xLights <2026>');
  await expect(said('Length')).toHaveText('4 frames');
  await expect(said('Embedded')).toContainText('xLights sequence (.xsq) (2');
  await expect(said('Embedded')).toContainText('FPP command triggers');
  await expect(said('Other headers')).toContainText('ZZ (1 byte)');
  await expect(said('Other headers')).toContainText('YY: a<b');
  await expect(said('Ranges')).toContainText('1,901-1,910 (10)');
  await expect(said('Ranges')).toContainText('and 3 more');
  await expect(said('Ranges')).not.toContainText('2,001');
});

test('a video whose details cannot be read says so instead of an empty window', async ({ page }) => {
  putFile(`${MEDIA}/videos/${P}.mp4`, 'x');
  await page.route('**/api/media/*/meta', (r) => r.fulfill({ status: 500, body: '' }));
  await pick(page, 'video', 'Videos', `${P}.mp4`, 'Video Info');
  await expect(page.locator('.modal.show')).toContainText(`Could not read the video info for ${P}.mp4.`);
});

test.describe('a script that will not load', () => {
// The refusal of the Save below.
test.use({ allowFailedRequests: [/\/api\/scripts\/undefined 400/] });
test('a script that could not be loaded says so, and Save writes no file', async ({ page }) => {
  putFile(`${MEDIA}/scripts/${P}.sh`, '#!/bin/sh\necho kept\n');
  await page.route(`**/api/Scripts/${P}.sh`, (r) => r.fulfill({ status: 500, body: '' }));
  await pick(page, 'scripts', 'Scripts', `${P}.sh`, 'Edit');
  const dialog = page.locator('#scriptEditorDialog');
  await expect(dialog.locator('#fileEditText')).toHaveText(`Could not load ${P}.sh.`);
  await dialog.locator('#fileViewerCloseButton').click();
  await expect(page.locator('.modal.show', { hasText: 'Save Failed' })).toBeVisible();
  expect(sh(`cat ${MEDIA}/scripts/${P}.sh`)).toBe('#!/bin/sh\necho kept\n');
  expect(sh(`ls ${MEDIA}/scripts`)).not.toContain('undefined');
});
});

test('Hide Empty Tabs hides and brings back the tabs with nothing in them at once', async ({ page, request }) => {
  putFile(`${MEDIA}/sequences/${P}.fseq`, 'x');
  const NAME = 'fileManagerHideEmptyTabs';
  const was = String((await (await request.get(`/api/settings/${NAME}`)).json()).value ?? '0');
  const level = String((await (await request.get('/api/settings/uiLevel')).json()).value ?? '0');
  await request.put(`/api/settings/${NAME}`, { data: '0' });
  await request.put('/api/settings/uiLevel', { data: '1' }); // an Advanced setting
  await page.route('**/api/files/Effects*', (r) => r.fulfill({ json: { status: 'ok', files: [] } }));
  try {
    await page.goto('/filemanager.php');
    await expect(row(page, 'Sequences', `${P}.fseq`)).toHaveCount(1);
    const effects = page.locator('#fileManagerTabs a[href="#tab-effects"]').locator('..');
    await expect(effects).not.toHaveClass(/d-none/);
    const box = page.locator(`#${NAME}`);
    await box.evaluate((e: HTMLElement) => e.click());
    await expect(effects).toHaveClass(/d-none/);
    await expect(page.locator('#fileManagerTabs a[href="#tab-sequence"]').locator('..')).not.toHaveClass(/d-none/);
    await box.evaluate((e: HTMLElement) => e.click());
    await expect(effects).not.toHaveClass(/d-none/);
  } finally {
    await request.put(`/api/settings/${NAME}`, { data: was });
    await request.put('/api/settings/uiLevel', { data: level || '0' });
  }
});

test('Add To Playlist shows how long each song is, and the playlist entry keeps it', async ({ page }) => {
  sh(`printf x > ${MEDIA}/music/${P}.mp3`);
  putFile(`${MEDIA}/playlists/${P}.json`, JSON.stringify({ name: P, version: 3, repeat: 0, loopCount: 0, empty: true, desc: '', random: 0,
    leadIn: [], mainPlaylist: [], leadOut: [], playlistInfo: { total_duration: 0, total_items: 0 } }));
  await page.route('**/api/media/*/duration', (r) => r.fulfill({ json: { [`${P}.mp3`]: { duration: 83.5 } } }));
  await pick(page, 'audio', 'Music', `${P}.mp3`, 'Add To Playlist');
  const dialog = page.locator('#bulkAdd');
  await expect(dialog.locator('#bulkAddList tr')).toContainText('01m:23s');
  await dialog.locator('#bulkAddPlaylist').selectOption(P);
  await dialog.locator('#bulkAddAddButton').click();
  await expect(dialog).toBeHidden();
  await expect.poll(() => JSON.parse(sh(`cat ${MEDIA}/playlists/${P}.json`)).mainPlaylist.map((e: any) => [e.mediaName, e.duration]))
    .toEqual([[`${P}.mp3`, 83.5]]);
});

test('the window of a script that ran closes with its Close button', async ({ page }) => {
  putFile(`${MEDIA}/scripts/${P}.sh`, '#!/bin/sh\necho fpp-tests ran\n');
  sh(`chmod 755 ${MEDIA}/scripts/${P}.sh`);
  await pick(page, 'scripts', 'Scripts', `${P}.sh`, 'Run');
  const close = page.locator('#runScriptDialogCloseButton');
  await expect(close).toBeEnabled({ timeout: 15_000 });
  await expect(page.locator('#runScriptText')).toHaveValue(/fpp-tests ran/);
  await close.click();
  await expect(page.locator('#runScriptDialog')).toBeHidden();
});

test('an almost full disk is warned about above the files', async ({ page }) => {
  const WARNING = 'storage device is almost full';
  sh(`mv /usr/bin/df /usr/bin/df.fpp-tests && printf '%s\\n' '#!/bin/sh' 'case "$*" in "-kP "*/upload) printf "Filesystem 1024-blocks Used Available Capacity Mounted\\nx 100 \${FPP_TESTS:-0} 1 $(cat /tmp/${P}-used)%% /\\n";; *) exec /usr/bin/df.fpp-tests "$@";; esac' > /usr/bin/df && chmod 755 /usr/bin/df`);
  try {
    sh(`printf 96 > /tmp/${P}-used`);
    await page.goto('/filemanager.php');
    await expect(page.locator('.alert-danger', { hasText: WARNING })).toBeVisible();
    sh(`printf 95 > /tmp/${P}-used`);
    await page.goto('/filemanager.php');
    await expect(page.locator('.alert-danger', { hasText: WARNING })).toHaveCount(0);
  } finally {
    sh(`mv -f /usr/bin/df.fpp-tests /usr/bin/df; rm -f /tmp/${P}-used`);
  }
});
