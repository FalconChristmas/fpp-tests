import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container, inPlayer } from './container';

// The File Manager's selection: a file the player would not delete is said
// to be still there, with the reason, and stays in the table (DeleteFile in
// fpp.js); and Clear takes the selection off, so nothing is left for Delete
// to act on (ClearSelections in fpp-filemanager.js).

test.skip(!container, 'seeds files inside the run-web.sh container');

// The delete that is refused is one the test asks for.
test.use({ allowFailedRequests: [/^DELETE \/api\/file\/Music\/fpp-tests-keep-\S+ \d+/] });

const DIR = '/home/fpp/media/music';
const A = 'fpp-tests-keep-a.mp3';
const B = 'fpp-tests-keep-b.mp3';

test.beforeEach(() => { inPlayer('sh', '-c', `cd ${DIR} && echo x > ${A} && echo x > ${B}`); });
test.afterEach(() => { inPlayer('sh', '-c', `cd ${DIR} && rm -rf ${A} ${B}`); });

const row = (page: Page, name: string) => page.locator('#tblMusic tbody tr').filter({ hasText: name });

async function open(page: Page) {
  await page.goto('/filemanager.php');
  await page.locator('#tab-audio-tab').click();
  await expect(page.locator('.bootstrap-table #tblMusic')).toBeAttached();
  await expect(row(page, A)).toHaveCount(1);
}

async function deleteSelected(page: Page) {
  await page.locator('#btnDeleteMusic').click();
  await page.locator('#confirmDeleteFile').getByRole('button', { name: 'Yes' }).click();
}

test('a file the player refuses to delete is named, with the reason, and keeps its row', async ({ page }) => {
  await open(page);
  await row(page, A).click();
  await page.route((u) => u.pathname === `/api/file/Music/${A}`, (route) => route.request().method() === 'DELETE'
    ? route.fulfill({ status: 500, json: { status: 'Unable to delete file', file: A, dir: 'Music' } }) : route.fallback());
  await deleteSelected(page);
  const said = page.locator('.modal.show', { hasText: 'Error deleting file' });
  await expect(said).toContainText(`Error deleting file "${A}": Unable to delete file`);
  await expect(row(page, A)).toHaveCount(1);
  await expect(row(page, B)).toHaveCount(1);
});

test('a file already gone when Delete is pressed is reported with what the player says', async ({ page }) => {
  await open(page);
  await row(page, A).click();
  inPlayer('rm', '-f', `${DIR}/${A}`);
  await deleteSelected(page);
  // The player's own words, whatever they are, follow the name.
  await expect(page.locator('.modal.show', { hasText: 'Error deleting file' })).toContainText(new RegExp(`"${A}": \\w+`));
  await expect(row(page, B)).toHaveCount(1);
});

test('Clear unselects the files, and Delete has nothing to delete', async ({ page }) => {
  await open(page);
  await row(page, A).click();
  await row(page, B).click({ modifiers: ['ControlOrMeta'] });
  await expect(page.locator('#tblMusic tr.selectedEntry')).toHaveCount(2);
  await expect(page.locator('#btnDeleteMusic')).toBeEnabled();
  await page.locator('#tab-audio input[value="Clear"]').click();
  await expect(page.locator('#tblMusic tr.selectedEntry')).toHaveCount(0);
  await expect(page.locator('#btnDeleteMusic')).toBeDisabled();
  // A file picked after it is the only one deleted.
  await row(page, B).click();
  await deleteSelected(page);
  await expect(row(page, B)).toHaveCount(0);
  await expect(row(page, A)).toHaveCount(1);
  expect(inPlayer('sh', '-c', `cd ${DIR} && ls | grep fpp-tests-keep`).trim()).toBe(A);
});
