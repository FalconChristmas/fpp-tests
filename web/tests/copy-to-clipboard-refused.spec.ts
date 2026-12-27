import { test, expect } from './fixtures';

// Copy buttons (fpp.js CopyTextToClipboard) in a browser that has a clipboard
// but refuses it: the text is copied the old way instead, and only when that
// fails too is the user told it was not copied.

test.beforeEach(async ({ page }) => {
  await page.goto('/about.php');
  await page.evaluate(() => {
    const w = window as any;
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: () => Promise.reject(new Error('fpp-tests: not focused')) } });
    document.addEventListener('copy', () => { w.fppTestsCopied = (document.activeElement as HTMLTextAreaElement).value; });
  });
});
const copy = (page: import('@playwright/test').Page, text: string) =>
  page.evaluate((t) => (window as any).CopyTextToClipboard(t).then(() => 'copied', (e: Error) => e.message), text);

test('a refused clipboard falls back to copying a selection', async ({ page }) => {
  expect(await copy(page, 'fpp-tests "one"\ntwo')).toBe('copied');
  expect(await page.evaluate(() => (window as any).fppTestsCopied)).toBe('fpp-tests "one"\ntwo');
  await expect(page.locator('body > textarea')).toHaveCount(0);
});

test('when neither way works the button is told, and nothing is left on the page', async ({ page }) => {
  for (const how of ['refuses', 'throws']) {
    await page.evaluate((how) => {
      document.execCommand = () => { if (how === 'throws') throw new Error('fpp-tests'); return false; };
    }, how);
    expect(await copy(page, 'fpp-tests'), how).toBe('Copy to clipboard failed');
    await expect(page.locator('body > textarea')).toHaveCount(0);
  }
});
