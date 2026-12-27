import { test, expect } from './fixtures';

// The Diagnostic Report wizard once its report is sent: going back through
// the steps and forward again does not send it a second time
// (diagnostic-report-send-step.spec.ts has the sending).  The report API is
// answered here; nothing is built or sent.

const FILE = '2026-11-11_10-00-00-fpp-tests-manual.zip';

test('a sent report is not sent again by going back and Next, and Done closes the wizard', async ({ page }) => {
  let sent = 0;
  await page.route('**/api/crashes/report', (r) => r.fulfill({ json: { Status: 'OK', File: FILE, Size: 2_400_000 } }));
  await page.route('**/api/crashes/disclosures', (r) => r.fulfill({ json: { rows: [], goesTo: 'FPP developers' } }));
  await page.route('**/api/crashes/upload/**', (r) => { sent++; return r.fulfill({ json: { Status: 'OK' } }); });
  await page.route('**/api/file/Crashes/**', (r) => r.fulfill({ json: { status: 'OK' } }));
  await page.goto('/index.php');
  await page.waitForFunction(() => typeof (window as any).ErNext === 'function');
  await page.keyboard.press('F8');
  const next = page.locator('#errorReportNextBtn');
  const step = (n: number) => page.locator(`#erStepBody${n}`);
  await next.click();
  await expect(page.locator('#errorReportDownloadArea')).toBeVisible();
  await next.click();
  await expect(next).toContainText('Send Report');
  await next.click();
  await page.locator('#confirmUploadCrash').getByRole('button', { name: 'Yes', exact: true }).click();
  await expect(step(3)).toBeVisible();

  await page.locator('#erStepBtn2').click();
  await expect(step(2)).toBeVisible();
  await expect(next).toBeEnabled();
  await expect(next).toHaveText(/^\s*Next\s*$/);
  await next.click();
  await expect(step(3)).toBeVisible();
  expect(sent).toBe(1);
  await page.locator('#errorReportCloseBtn').click();
  await expect(page.locator('#errorReportDialog')).toBeHidden();
});
