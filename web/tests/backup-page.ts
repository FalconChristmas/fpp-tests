import type { Page } from '@playwright/test';

// Restores the backup file $content, chosen on the Backup page as $name, with
// everything restored; the page it answers with is left open.
export async function restoreOnPage(page: Page, name: string, content: string) {
  await page.goto('/backup.php');
  await page.locator('#btnUploadConfig').setInputFiles({ name, mimeType: 'application/json', buffer: Buffer.from(content) });
  await page.locator('#restorearea').selectOption('all');
  const answered = page.waitForEvent('load');
  // The form is in a tab that need not be the open one.
  await page.locator('#btnRestoreConfig').evaluate((b) => (b as HTMLButtonElement).form!.requestSubmit(b as HTMLButtonElement));
  await answered;
}
