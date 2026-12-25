import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { modalSettled } from './dialogs';

// The Diagnostic Report wizard (F8) around the build and send that
// diagnostic-report-send-step.spec.ts covers: what step 2 says about this
// player, the steps gone back to, the wizard closed while a report builds,
// and the GitHub issue its last step opens.  The player's report API is
// answered by the test and window.open is caught, so nothing is built, sent
// or opened.

const FILE = '2026-11-11_10-00-00-fpp-tests-manual.zip';
const PREVIEW = {
  advancedView: { Version: '98.7-fpp-tests', Platform: 'Raspberry Pi', Variant: 'Pi 4 & <b>co</b>', OSVersion: 'v2099-01', Kernel: '6.9.9', Mode: 'player' },
  branch: 'fpp-tests-branch', plugins: ['fpp-tests-one', 'fpp-tests-two'],
};

async function wizard(page: Page, o: { preview?: object | number; build?: object; hold?: Promise<void> } = {}) {
  await page.addInitScript(() => {
    (window as any).__fppTestsOpened = [];
    window.open = ((...args: unknown[]) => { (window as any).__fppTestsOpened.push(args); return null; }) as typeof window.open;
  });
  // Should the page open it some other way, it still goes nowhere.
  await page.route('https://github.com/**', (r) => r.abort());
  await page.route('**/api/errorReport/preview', (r) =>
    typeof o.preview === 'number' ? r.fulfill({ status: o.preview, body: 'fpp-tests' }) : r.fulfill({ json: o.preview ?? PREVIEW }));
  let builds = 0;
  await page.route('**/api/crashes/report', async (r) => {
    builds++;
    if (o.hold) await o.hold;
    await r.fulfill({ json: { Status: 'OK', File: FILE, Size: 2_400_000, ...o.build } });
  });
  await page.route('**/api/crashes/disclosures', (r) => r.fulfill({ json: { rows: [], goesTo: 'FPP developers' } }));
  await page.route('**/api/crashes/upload/**', (r) => r.fulfill({ json: { Status: 'OK' } }));
  await page.route('**/api/file/Crashes/**', (r) => r.fulfill({ json: { status: 'OK' } }));
  await page.goto('/index.php');
  await page.waitForFunction(() => typeof (window as any).ErNext === 'function');
  await openWizard(page);
  return { builds: () => builds };
}
const dialog = (page: Page) => page.locator('#errorReportDialog');
async function openWizard(page: Page) {
  await page.keyboard.press('F8');
  await expect(dialog(page)).toBeVisible();
  await modalSettled(page, 'errorReportDialog');
}
const next = (page: Page) => page.click('#errorReportNextBtn');

test('step 2 shows the version, hardware and plugins the report is about, and the steps can be gone back to', async ({ page }) => {
  const seen = await wizard(page);
  await expect(page.locator('#erStepBtn2'), 'nothing built yet').toBeDisabled();
  await next(page);
  await expect(page.locator('#errorReportDownloadText')).toContainText(FILE);
  await next(page);
  const about = page.locator('#errorReportVital');
  await expect(about).toBeVisible();
  for (const said of ['FPP Version: 98.7-fpp-tests', 'Platform: Raspberry Pi (Pi 4 & <b>co</b>)', 'OS: v2099-01',
    'Branch: fpp-tests-branch', 'Mode: player', 'Kernel: 6.9.9', 'Plugins: fpp-tests-one, fpp-tests-two']) {
    await expect(about).toContainText(said);
  }
  // Back to look at the report again, and on: the same report, not a new one.
  await page.click('#erStepBtn1');
  await expect(page.locator('#erStepBody1')).toBeVisible();
  await expect(page.locator('#erStepBody2')).toBeHidden();
  await expect(page.locator('#errorReportDownloadText')).toContainText(FILE);
  await page.click('#erStepBtn2');
  await expect(page.locator('#erStepBody2')).toBeVisible();
  expect(seen.builds()).toBe(1);
});

test("with the player's details not to be had, step 2 still says what kind of thing is sent", async ({ page }) => {
  await wizard(page, { preview: 500 });
  await next(page);
  await expect(page.locator('#errorReportDownloadText')).toContainText(FILE);
  await next(page);
  await expect(page.locator('#errorReportVital')).toHaveText('System information and plugin list.');
});

test('Open GitHub opens a new issue naming the report, the version and the hardware', async ({ page }) => {
  await wizard(page);
  await next(page);
  await expect(page.locator('#errorReportDownloadText')).toContainText(FILE);
  await next(page);
  await expect(page.locator('#errorReportVital')).toContainText('98.7-fpp-tests');
  await next(page);
  const ask = page.locator('#confirmUploadCrash');
  await expect(ask).toBeVisible();
  await modalSettled(page, 'confirmUploadCrash');
  await ask.getByRole('button', { name: 'Yes', exact: true }).click();
  await expect(page.locator('#erStepBody3')).toBeVisible();
  await page.click('#errorReportOpenGHBtn');

  const opened: string[][] = await page.evaluate(() => (window as any).__fppTestsOpened);
  expect(opened).toHaveLength(1);
  const url = new URL(opened[0][0]);
  expect(url.origin + url.pathname).toBe('https://github.com/FalconChristmas/fpp/issues/new');
  expect(url.searchParams.get('template')).toBe('bug_report.md');
  expect(url.searchParams.get('title')).toBe(`Diagnostic report ${FILE}`);
  const lines = url.searchParams.get('body')!.split('\n');
  expect(lines).toContain('FPP 98.7-fpp-tests on Raspberry Pi (Pi 4 & <b>co</b>)');
  expect(lines).toContain(`**Report file**: ${FILE} (sent via crash upload)`);
  // The page's own address is not given away to the other site.
  expect(opened[0].slice(1)).toEqual(['_blank', 'noopener']);
});

test('a report that finishes building with the wizard closed is there when it is opened again', async ({ page }) => {
  // A build takes minutes on a slow player, and F8 also closes the wizard.
  let finish!: () => void;
  const hold = new Promise<void>((r) => { finish = r; });
  const seen = await wizard(page, { hold, build: { Minimal: true } });
  await next(page);
  await expect.poll(seen.builds).toBe(1);
  await page.keyboard.press('F8');
  await expect(dialog(page)).toBeHidden();
  await modalSettled(page, 'errorReportDialog');

  const built = page.waitForResponse('**/api/crashes/report');
  finish();
  await built;
  await openWizard(page);
  await expect(page.locator('#errorReportDownloadText')).toContainText(FILE);
  await expect(page.locator('#errorReportStatus')).toContainText('this is a minimal report with basic system information only');
  expect(seen.builds(), 'not built a second time').toBe(1);
  // And it can be gone on with.
  await next(page);
  await expect(page.locator('#erStepBody2')).toBeVisible();
});
