import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container, inPlayer } from './container';
import { MEDIA, setSettingInFile, settingInFile, snapshotSettings } from './settings-file';

// The setup wizard's Restore from Backup when it can't go ahead: a File Copy
// restore with something missing is refused before the confirmation, and one
// not confirmed copies nothing; an upload that fails says so and can be tried
// again.  A new player's owner is told the restore ran only when it did.
//
// Coverage: no fix is behind these.

test.skip(!container, 'needs the player run-web.sh serves (FPP_TESTS_WEB_CONTAINER)');

const FOLDER = 'fpp-tests-setup-refusals';
let restoreSettings: () => void;
test.beforeEach(() => {
  restoreSettings = snapshotSettings();
  setSettingInFile('initialSetup-02', '0');
  inPlayer('sh', '-c', `mkdir -p ${MEDIA}/backups/${FOLDER}/config && echo '{}' > ${MEDIA}/backups/${FOLDER}/config/fpp-tests.json`);
});
test.afterEach(() => {
  inPlayer('rm', '-rf', `${MEDIA}/backups/${FOLDER}`);
  restoreSettings();
});

async function open(page: Page) {
  await page.goto('/initialSetup.php');
  await page.click('#restoreSetupBtn');
  await expect(page.locator('#restoreDialog')).toBeVisible();
}

test('a File Copy restore with no folder, area, drive or host is refused, and one not confirmed copies nothing', async ({ page }) => {
  const copies: string[] = [];
  const asked: string[] = [];
  page.on('dialog', (d) => { asked.push(d.message()); return d.dismiss(); });
  await page.route('**/copystorage.php**', (r) => { copies.push(r.request().url()); return r.fulfill({ body: 'fpp-tests' }); });
  await open(page);
  await page.selectOption('#restoreType', 'filecopy');
  await page.selectOption('#fileCopyDirection', 'FROMLOCAL');
  await expect(page.locator(`#fcPathSelect option[value="${FOLDER}"]`)).toHaveCount(1, { timeout: 15_000 });

  const dlg = page.locator('#dialogOKPopup');
  const refused = async (says: string) => {
    await page.click('#fileCopyRestoreBtn');
    await expect(dlg).toContainText(says);
    await expect(dlg.locator('.modal-title')).toHaveText('Restore Failed');
    await dlg.locator('button', { hasText: 'Close' }).click();
    await expect(dlg).toBeHidden();
  };
  // A list with nothing in it, as one still loading or with no backups has.
  const path = (options: string) => page.locator('#fcPathSelect').evaluate((e, o) => { e.innerHTML = o; }, options);
  await path('');
  await refused('No backup path specified');
  await path(`<option value="${FOLDER}">${FOLDER}</option>`);
  for (const box of await page.locator('.fcFlag').all()) await box.uncheck();
  await refused('No items selected to restore');
  await page.check('#fcFlagPlaylists');

  await page.selectOption('#fileCopyDirection', 'FROMUSB');
  await page.locator('#fcUSBDevice').evaluate((e) => { e.innerHTML = '<option value="none">none</option>'; });
  await path(`<option value="${FOLDER}">${FOLDER}</option>`);
  await refused('No USB device selected');
  await page.selectOption('#fileCopyDirection', 'FROMREMOTE');
  await page.locator('#fcHost').evaluate((e) => { e.innerHTML = ''; });
  await path(`<option value="${FOLDER}">${FOLDER}</option>`);
  await refused('No remote host specified');
  expect(asked, 'asked to confirm a restore that could not run').toEqual([]);

  await page.selectOption('#fileCopyDirection', 'FROMLOCAL');
  await expect(page.locator(`#fcPathSelect option[value="${FOLDER}"]`)).toHaveCount(1, { timeout: 15_000 });
  await page.selectOption('#fcPathSelect', FOLDER);
  await page.click('#fileCopyRestoreBtn');
  await expect.poll(() => asked.length).toBe(1);
  expect(asked[0]).toContain("Confirm File restore of 'Playlists'");
  expect(asked[0]).toContain('overwrite any current files');
  await expect(page.locator('#restoreDialog')).toBeVisible();
  expect(copies).toEqual([]);
});

test('a backup dropped on the dialog is taken, and an upload that fails says so and can be tried again', async ({ page }) => {
  await open(page);
  const button = page.locator('#uploadRestoreBtn');
  await expect(button).toBeDisabled();
  const zone = page.locator('#dropZone');
  const data = await page.evaluateHandle(() => {
    const d = new DataTransfer();
    d.items.add(new File(['{}'], 'fpp-tests-backup.json', { type: 'application/json' }));
    return d;
  });
  await zone.dispatchEvent('dragover', { dataTransfer: data });
  await expect(zone).toHaveClass(/drag-over/);
  await zone.dispatchEvent('drop', { dataTransfer: data });
  await expect(zone).not.toHaveClass(/drag-over/);
  await expect(page.locator('#restoreFileName')).toHaveText('fpp-tests-backup.json');
  await expect(button).toBeEnabled();

  let answer: { status: number; body: string } = { status: 500, body: '' };
  let uploads = 0;
  await page.route((u) => u.pathname.endsWith('/initialSetup.php'), (r) => {
    if (r.request().method() !== 'POST') return r.fallback();
    uploads++;
    expect(r.request().postData()).toContain('filename="fpp-tests-backup.json"');
    return r.fulfill(answer);
  });
  const status = page.locator('#restoreStatus');
  for (const [a, says] of [
    [{ status: 500, body: '' }, 'Upload failed: '],
    [{ status: 413, body: 'fpp-tests too large' }, 'Server response: fpp-tests too large'],
    [{ status: 200, body: '<!DOCTYPE html><html></html>' }, 'Server returned the page HTML instead of JSON'],
    [{ status: 200, body: JSON.stringify({ Status: 'Error', Message: 'fpp-tests not a backup' }) }, 'fpp-tests not a backup'],
  ] as const) {
    answer = a;
    const n = uploads;
    await button.click();
    await expect(status).toContainText(says);
    await expect(status).toHaveClass(/alert-danger/);
    await expect(button).toBeEnabled();
    await expect(button).toContainText('Upload & Restore');
    expect(uploads).toBe(n + 1);
  }
  await expect(page).toHaveURL(/initialSetup\.php/);
  expect(settingInFile('initialSetup-02')).toBe('0');

  // Taken back, there is nothing to upload.
  await page.locator('#restoreFileInfo button').click();
  await expect(page.locator('#restoreFileInfo')).toBeHidden();
  await expect(button).toBeDisabled();
});
