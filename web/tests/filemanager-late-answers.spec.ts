import { test, expect } from './fixtures';
import type { Page, Route } from '@playwright/test';
import { container, inPlayer } from './container';
import { putFile } from './settings-file';
import { fseqV2 } from './fseq';

// The File Manager's lists (js/fpp-filemanager.js) when answers come late, out
// of order or not at all, and what Sequence Info can then say of the media.

test.skip(!container, 'writes files inside the run-web.sh container');

const MEDIA = '/home/fpp/media', P = 'fpp-tests-fml';
const sh = (script: string) => inPlayer('sh', '-c', script);
test.afterEach(() => sh(`rm -f ${MEDIA}/*/${P}*`));
const row = (page: Page, table: string, name: string) => page.locator(`#tbl${table} tbody tr`).filter({ hasText: name });
const list = (name: string) => ({ status: 'ok', files: [{ name, mtime: '2026-01-01  00:00:00', sizeBytes: 1, sizeHuman: '1 B' }] });

test('an old listing that fails after a newer one arrived is no error, and its files are not shown', async ({ page }) => {
  const asked: Route[] = [];
  await page.goto('/filemanager.php');
  await expect.poll(() => page.evaluate(() => (window as any).$.active)).toBe(0);
  await page.route('**/api/files/Scripts*', (r) => { asked.push(r); });
  const refresh = () => page.evaluate(() => (window as any).GetFiles('Scripts'));
  for (let i = 1; i <= 3; i++) { await refresh(); await expect.poll(() => asked.length).toBe(i); }
  await asked[2].fulfill({ json: list(`${P}-new.sh`) });
  await expect(row(page, 'Scripts', `${P}-new.sh`)).toHaveCount(1);
  await asked[0].fulfill({ status: 500, body: '' });
  await asked[1].fulfill({ json: list(`${P}-old.sh`) });
  // jQuery counts a request done once its handlers have run.
  await expect.poll(() => page.evaluate(() => (window as any).$.active)).toBe(0);
  const error = page.locator('.modal', { hasText: 'Error loading list of files in Scripts' });
  await expect(error).toHaveCount(0);
  await expect(row(page, 'Scripts', `${P}-new.sh`)).toHaveCount(1);
  await expect(row(page, 'Scripts', `${P}-old.sh`)).toHaveCount(0);

  // The control: the newest one failing is said.
  await refresh();
  await expect.poll(() => asked.length).toBe(4);
  await asked[3].fulfill({ status: 500, body: '' });
  await expect(error).toBeVisible();
});

test("files uploaded together are listed with one look at the player's folders", async ({ page }) => {
  await page.goto('/filemanager.php');
  await expect.poll(() => page.evaluate(() => (window as any).$.active)).toBe(0);
  let looks = 0;
  page.on('request', (r) => { if (/\/api\/files\/Sequences($|\?)/.test(r.url())) looks++; });
  await page.evaluate(() => { for (let i = 0; i < 4; i++) (window as any).QueueGetAllFiles(); });
  await expect.poll(() => looks).toBe(1);
  await expect.poll(() => page.evaluate(() => (window as any).$.active)).toBe(0);
  // A second look would have been queued before this one.
  await page.evaluate(() => (window as any).QueueGetAllFiles());
  await expect.poll(() => looks).toBe(2);
});

test('Sequence Info says the media is there or missing only when it can tell', async ({ page }) => {
  putFile(`${MEDIA}/sequences/${P}.fseq`, fseqV2({ stepMs: 25, channels: 6, frames: 4 }));
  putFile(`${MEDIA}/music/${P}-song.mp3`, 'x');
  let media = '';
  await page.route('**/api/sequence/*/meta', (r) => r.fulfill({ json: { Name: `${P}.fseq`, Version: '2.0', ID: '0', StepTime: 25, NumFrames: 4,
    MaxChannel: 6, ChannelCount: 6, CompressionType: 0, variableHeaders: { mf: media } } }));
  let music = true;
  await page.route('**/api/files/Music*', (r) => (music ? r.continue() : undefined));
  const cell = async (name: string) => {
    media = name;
    await page.goto(`/filemanager.php?fpp-tests=${Date.now()}`);
    if (music) await expect(row(page, 'Music', `${P}-song.mp3`)).toHaveCount(1);
    await page.locator('#tab-sequence-tab').click();
    await row(page, 'Sequences', `${P}.fseq`).click();
    await page.locator('#tab-sequence input[value="Sequence Info"]').first().click();
    const td = page.locator('#SequenceViewer table tr').filter({ has: page.locator('th', { hasText: /^Media\b/ }) }).locator('td');
    await expect(td).toContainText(name);
    return td.innerText();
  };
  expect(await cell(`C:\\show\\${P}-song.mp3`)).toContain(`Found in FPP: music/${P}-song.mp3`);
  expect(await cell(`${P}-other.mp3`)).toContain('Not found in FPP');
  // It plays from an exFAT drive, and not from another.
  expect(await cell(`${P}-SONG.mp3`)).not.toMatch(/ound in FPP/);
  music = false;
  expect(await cell(`${P}-other.mp3`)).not.toMatch(/ound in FPP/);
});

test('sequences are listed without a frame rate when it cannot be read', async ({ page }) => {
  putFile(`${MEDIA}/sequences/${P}.fseq`, fseqV2({ stepMs: 25, channels: 6, frames: 4 }));
  let answer: string = '{}';
  await page.route('**/api/files/Sequences/fps', (r) => r.fulfill({ contentType: 'application/json', body: answer }));
  await page.goto('/filemanager.php');
  await expect(row(page, 'Sequences', `${P}.fseq`)).toHaveCount(1);
  answer = 'null';
  await page.goto('/filemanager.php?fpp-tests=2');
  await expect(row(page, 'Sequences', `${P}.fseq`)).toHaveCount(1);
  answer = JSON.stringify({ [`${P}.fseq`]: 40 });
  await page.goto('/filemanager.php?fpp-tests=3');
  await expect(row(page, 'Sequences', `${P}.fseq`)).toContainText('40');
});
