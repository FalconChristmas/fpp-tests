import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { failApi } from './fail-api';

// The File Manager's play, copy and rename dialogs when the player goes away
// or cannot write the file (filemanager-play-in-page.spec.ts and
// filemanager-rename-copy-existing.spec.ts have the rest), and the file
// viewer's Close.  The files are made up; the answers are the test's.

const call = (page: Page, fn: string, ...args: string[]) =>
  page.evaluate(([fn, args]) => { (window as any)[fn as string](...(args as string[])); }, [fn, args] as const);

test.beforeEach(({ page }) => page.goto('/filemanager.php'));

test('a song that cannot be fetched because the player is gone says so, not that the browser cannot play it', async ({ page }) => {
  await failApi(page, '/api/file/Music/fpp-tests-gone.mp3', 'abort', { methods: ['GET', 'HEAD'] });
  await call(page, 'PlayFileInBrowser', 'Music', 'fpp-tests-gone.mp3');
  const dialog = page.locator('#playInBrowserDialog');
  await expect(dialog).toContainText('The file could not be loaded from FPP (the connection was lost).');
  await expect(dialog).not.toContainText("can't play this file");
});

for (const [fn, what] of [['CopyFile', 'copy'], ['RenameFile', 'rename']] as const) {
  test(`a ${what} the player could not write says that, or what the player gave as the reason`, async ({ page }) => {
    let answer: object = { status: 'failure' };
    await page.route((u) => u.pathname.startsWith(`/api/file/Scripts/${what}/`), (r) => r.fulfill({ json: answer }));
    page.on('dialog', (d) => d.accept('fpp-tests-new.sh'));
    const error = page.locator('#dialogOKPopup');
    await call(page, fn, 'Scripts', 'fpp-tests-old.sh');
    await expect(error).toContainText('Error: the file could not be written.');
    answer = { status: 'Disk <b>full</b>' };
    await call(page, fn, 'Scripts', 'fpp-tests-old.sh');
    await expect(error).toContainText('Error: Disk <b>full</b>');
  });
}

test("the file viewer's Close button closes it", async ({ page }) => {
  await page.route((u) => u.pathname === '/api/file/Scripts/fpp-tests-view.sh', (r) => r.fulfill({ contentType: 'text/plain', body: 'echo fpp-tests' }));
  await call(page, 'ViewFile', 'Scripts', 'fpp-tests-view.sh');
  const viewer = page.locator('#fileViewerDialog');
  await expect(viewer).toContainText('echo fpp-tests');
  await viewer.locator('#fileViewerCloseButton').click();
  await expect(viewer).toBeHidden();
});
