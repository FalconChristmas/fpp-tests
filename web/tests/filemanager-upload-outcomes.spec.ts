import { createHash } from 'crypto';
import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container, docker, inPlayer } from './container';

// What an upload through the File Manager page leaves on disk: FilePond
// sends the file to upload/ (api/file/upload, in chunks), and once that
// succeeds the page asks api/file/move to put it in its media directory.
// An upload of a name already there replaces the file; one that fails is
// reported and moves nothing, so the file already there is left as it was;
// and a move that fails is reported, with the upload kept in upload/.

test.skip(!container, 'checks the uploaded files inside the run-web.sh container');

const MEDIA = '/home/fpp/media';
const NAME = 'fpp-tests-upload-outcome.mp3';
const SONG = `${MEDIA}/music/${NAME}`;
const UPLOADED = `${MEDIA}/upload/${NAME}`;
const OLD = Buffer.alloc(1000, 0x11);
const NEW = Buffer.alloc(4096, 0x22);
const HOLD = 'sleep 61.37';

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const shaOf = (path: string) => inPlayer('sh', '-c', 'sha256sum "$1" 2>/dev/null | cut -d" " -f1', 'sh', path).trim();
const put = (path: string, b: Buffer) => inPlayer('sh', '-c', `printf '%s' '${b.toString('base64')}' | base64 -d > "$1"`, 'sh', path);

function row(page: Page, name: string) {
  return page.locator('#tblMusic tbody tr').filter({ has: page.locator('td:first-child', { hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }) });
}

async function openAudio(page: Page) {
  await page.goto('/filemanager.php#tab-audio');
  await page.locator('#tab-audio-tab').click();
  await expect(page.locator('#tab-audio')).toBeVisible();
}

async function upload(page: Page, buffer: Buffer) {
  await page.locator('input.filepond--browser').setInputFiles({ name: NAME, mimeType: 'audio/mpeg', buffer });
  return page.locator('.filepond--item').filter({ hasText: NAME }).locator('.filepond--file-status-main');
}

test.afterEach(() => {
  inPlayer('sh', '-c', `pkill -f "${HOLD.replace('.', '[.]')}" || true`);
  inPlayer('sh', '-c', 'rm -rf -- "$1" "$2" "$2".*', 'sh', SONG, UPLOADED);
});

test('an upload of a name already in Music replaces that song, and the table still lists it once', async ({ page, request }) => {
  put(SONG, OLD);
  await openAudio(page);
  await expect(row(page, NAME)).toHaveCount(1);

  const relisted = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/files/Music', { timeout: 30_000 });
  const status = await upload(page, NEW);
  await expect(status).toHaveText('Upload complete', { timeout: 30_000 });
  await expect.poll(() => shaOf(SONG), { timeout: 15_000 }).toBe(sha(NEW));
  expect(shaOf(UPLOADED), 'the upload was left in upload/').toBe('');

  const listed = ((await (await request.get('/api/files/music')).json()).files as any[]).filter((f) => f.name === NAME);
  expect(listed.map((f) => Number(f.sizeBytes))).toEqual([NEW.length]);
  // The listing the finished upload asks for has the song once, not
  // beside its old self.
  await relisted;
  await page.waitForFunction(() => (window as any).fileListApplied.Music === (window as any).fileListSeq);
  await expect(row(page, NAME)).toHaveCount(1);
  await expect(page.locator('#dialogOKPopup')).toBeHidden();
});

test.describe('an upload that fails', () => {
  // The server refuses the chunk: a copy of the name left in upload/ by an
  // earlier upload is locked (a shared flock stands in for whatever holds
  // it), so the assembly is refused with a 500, and FilePond's retries are
  // refused too.
  test.use({ allowFailedRequests: [/^PATCH \/api\/file\/upload\b.* 500$/] });

  test('says so, and moves nothing over the song already in Music', async ({ page }) => {
    put(SONG, OLD);
    put(UPLOADED, Buffer.from('stale part of an earlier upload'));
    docker('exec', '-d', container, 'flock', '-s', UPLOADED, ...HOLD.split(' '));
    await expect.poll(() => inPlayer('sh', '-c', 'flock -n -x "$1" true && echo free || echo held', 'sh', UPLOADED).trim(),
      { timeout: 5_000 }).toBe('held');

    const moves: string[] = [];
    page.on('request', (r) => { if (new URL(r.url()).pathname.startsWith('/api/file/move/')) moves.push(r.url()); });
    await openAudio(page);
    await expect(row(page, NAME)).toHaveCount(1);
    const status = await upload(page, NEW);
    await expect(status).toHaveText('Error during upload', { timeout: 30_000 });
    await expect(page.locator('.jGrowl-message', { hasText: `Upload of ${NAME} failed` })).toBeVisible();
    // A move would be asked for as the failure is reported: give one 2 s
    // to show up, and its rename time to land.
    await expect(page.waitForRequest((r) => new URL(r.url()).pathname.startsWith('/api/file/move/'), { timeout: 2_000 }),
      'the failed upload was moved into Music').rejects.toThrow();
    expect(moves, 'the failed upload was moved into Music').toEqual([]);
    expect(shaOf(SONG), 'the song already in Music was changed').toBe(sha(OLD));
    await expect(row(page, NAME)).toHaveCount(1);
  });
});

test('a move into Music that fails says why and keeps the upload in upload/', async ({ page }) => {
  // Regression: 1959c8269.  It said "Upload complete".
  // A directory where the song would go: the rename over it fails.
  inPlayer('mkdir', '-p', SONG);
  await openAudio(page);
  const status = await upload(page, NEW);
  const dialog = page.locator('#dialogOKPopup');
  await expect(dialog).toBeVisible({ timeout: 30_000 });
  await expect(dialog).toContainText('File Move Error');
  await expect(dialog).toContainText("Couldn't move music file");
  expect(shaOf(UPLOADED), 'the uploaded file was lost').toBe(sha(NEW));
  // The item said "Upload complete" even so, all there was to see once the
  // dialog was closed.
  await expect(status).toHaveText('Not moved');
  await expect(page.locator('.filepond--item').filter({ hasText: NAME })).toHaveAttribute('data-filepond-item-state', 'processing-error');
});
