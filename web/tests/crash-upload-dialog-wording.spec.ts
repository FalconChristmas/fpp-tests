import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { modalSettled } from './dialogs';

// What the dialog that asks before reports are sent says for each kind of
// report (ShowCrashUploadDialog() in fpp.js).  A Diagnostic Report
// (...-manual.zip) carries the player's hardware, network and system details
// and is sent even when crash reports are turned off, so the user has to be
// told that before Yes; a crash report does neither.  The dialog is opened as
// the pages do it, the disclosures are the test's, and nothing is sent.
// (crash-upload-dialog.spec.ts has the real disclosures.)

const CRASH = ['2026-01-01-fpp-tests.zip', '2026-01-02-fpp-tests.zip'];
const MANUAL = ['2026-01-03-fpp-tests-manual.zip', '2026-01-04-fpp-tests-manual.zip'];
const DIAGNOSTICS = 'network settings (IP and MAC addresses, routes)';
const CRASH_SETTING = 'A report written after a crash includes only what the crash report setting allowed at the time.';

async function ask(page: Page, files: string[], disclosures: object | number = {
  goesTo: 'fpp-tests people', rows: [{ item: 'crash reports', body: 'fpp-tests: <b>where it crashed</b>' }, { item: 'your settings', body: 'fpp-tests: the settings' }],
}) {
  const sent: string[] = [];
  await page.route('**/api/crashes/upload/**', (r) => { sent.push(r.request().url()); return r.fulfill({ json: { Status: 'OK' } }); });
  await page.unroute('**/api/crashes/disclosures');
  await page.route('**/api/crashes/disclosures', (r) =>
    typeof disclosures === 'number' ? r.fulfill({ status: disclosures, body: 'fpp-tests' }) : r.fulfill({ json: disclosures }));
  await page.goto('/index.php');
  await page.evaluate((f) => (window as any).UploadAndDeleteCrashReports(f, { showResults: false }), files);
  const dlg = page.locator('#confirmUploadCrash');
  await expect(dlg).toBeVisible();
  await modalSettled(page, 'confirmUploadCrash');
  return { dlg, title: dlg.locator('.modal-title'), sent };
}

test('a Diagnostic Report is called one, and says what else is in it and that it is sent whatever the setting', async ({ page }) => {
  const one = await ask(page, MANUAL.slice(0, 1));
  await expect(one.title).toHaveText('Send Diagnostic Report');
  await expect(one.dlg).toContainText('Send the following diagnostic report to fpp-tests people, then delete it from this player?');
  await expect(one.dlg).toContainText('This report was made on request');
  await expect(one.dlg).toContainText('It is sent even if your crash report setting is');
  await expect(one.dlg).toContainText(DIAGNOSTICS);
  await expect(one.dlg, 'nothing crashed').not.toContainText(CRASH_SETTING);

  const two = await ask(page, MANUAL);
  await expect(two.title).toHaveText('Send Diagnostic Reports');
  await expect(two.dlg).toContainText('then delete them from this player?');
  await expect(two.dlg).toContainText('These reports were made on request');
  await expect(two.dlg).toContainText('They also include');
  await expect(two.dlg.locator('ul li')).toHaveText(MANUAL);
});

test('a crash report says the setting decided what is in it, and nothing about diagnostics', async ({ page }) => {
  const { dlg, title } = await ask(page, CRASH);
  await expect(title).toHaveText('Send Crash Reports');
  await expect(dlg).toContainText(CRASH_SETTING);
  await expect(dlg).toContainText('They include:');
  await expect(dlg).not.toContainText(DIAGNOSTICS);
  await expect(dlg).not.toContainText('made on request');
});

test('both kinds at once: it says which are Diagnostic Reports and what each kind has', async ({ page }) => {
  const { dlg, title } = await ask(page, [CRASH[0], MANUAL[0]]);
  await expect(title).toHaveText('Send Crash Reports');
  await expect(dlg).toContainText('A report whose name ends in -manual is a Diagnostic Report');
  await expect(dlg).toContainText(DIAGNOSTICS);
  await expect(dlg).toContainText(CRASH_SETTING);
});

test("each item's (?) explains it", async ({ page }) => {
  const { dlg } = await ask(page, CRASH.slice(0, 1));
  const help = dlg.locator('.crashDisclosureHelp');
  await expect(help).toHaveCount(2);
  await help.nth(0).hover();
  const popover = page.locator('.crash-disclosure-popover');
  await expect(popover).toBeVisible();
  await expect(popover.locator('.popover-header')).toHaveText('Crash reports');
  await expect(popover.locator('.popover-body')).toHaveText('fpp-tests: where it crashed');
});

test('with the list of what is sent not to be had, it points to Settings > Privacy, and No sends nothing', async ({ page }) => {
  const { dlg, sent } = await ask(page, CRASH.slice(0, 1), 500);
  await expect(dlg).toContainText('Send the following crash report, then delete it from this player?');
  await expect(dlg.locator('a[href="settings.php#settings-privacy"]')).toHaveText('Settings › Privacy');
  await expect(dlg).not.toContainText('It includes:');
  await dlg.getByRole('button', { name: 'No', exact: true }).click();
  await expect(dlg).toBeHidden();
  await modalSettled(page, 'confirmUploadCrash');
  expect(sent).toEqual([]);
});
