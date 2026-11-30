import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';

// CloseModalDialog() in fpp.js.  Bootstrap's Modal.hide() does nothing while
// the dialog is still fading in, so a dialog closed by work that finished
// inside the fade (a quick save, a fast lookup) stayed open: seen first as
// the script editor staying up after Save (filemanager-editors.spec.ts).
// The close now waits for the dialog to be shown, and only closes the
// dialog it was asked to: DoModalDialog() makes a new instance each time an
// id is opened, and one opened again in the meantime stays open (f9c20b37f).

const settled = (page: Page, id: string) =>
  page.waitForFunction((i) => {
    const m = (window as any).bootstrap.Modal.getInstance(document.getElementById(i));
    return !m || !m._isTransitioning;
  }, id);

// Records each shown.bs.modal and hide.bs.modal from here on, as "shown <id>"
// or "hide <id>".  A close put off until a dialog is shown runs inside that
// dialog's shown.bs.modal, so once every open has been shown any wrong close
// has already started.
const watchModals = (page: Page) =>
  page.evaluate(() => {
    const w = window as any;
    w.fppTestsModalEvents = [];
    for (const type of ['shown.bs.modal', 'hide.bs.modal'])
      document.addEventListener(type, (e) => w.fppTestsModalEvents.push(`${type.split('.')[0]} ${(e.target as HTMLElement).id}`));
  });
const modalEvents = (page: Page) => page.evaluate(() => (window as any).fppTestsModalEvents as string[]);

const open = (page: Page, id: string, body: string) =>
  page.evaluate(([i, b]) => (window as any).DoModalDialog({ id: i, title: 'fpp-tests', body: b, class: 'modal-sm',
    keyboard: true, backdrop: true, buttons: { Close: () => (window as any).CloseModalDialog(i) } }), [id, body]);

test.beforeEach(async ({ page }) => {
  await page.goto('/index.php');
});

test('a dialog closed while it is still fading in closes once it is shown', async ({ page }) => {
  await page.evaluate(() => {
    (window as any).DoModalDialog({ id: 'fppTestsFade', title: 'fpp-tests', body: 'quick', buttons: {} });
    (window as any).CloseModalDialog('fppTestsFade');
  });
  await expect(page.locator('#fppTestsFade')).toBeHidden();
  await settled(page, 'fppTestsFade');
  await expect(page.locator('body')).not.toHaveClass(/modal-open/);
});

test('a dialog closed in its fade and opened again straight away stays open', async ({ page }) => {
  // The close is put off until the first open is shown; by then the id has
  // been opened again, and that open must not be the one closed.
  await watchModals(page);
  await page.evaluate(() => {
    const w = window as any;
    w.DoModalDialog({ id: 'fppTestsAgain', title: 'fpp-tests', body: 'first', buttons: {} });
    w.CloseModalDialog('fppTestsAgain');
    w.DoModalDialog({ id: 'fppTestsAgain', title: 'fpp-tests', body: 'second', buttons: {} });
  });
  const dialog = page.locator('#fppTestsAgain');
  await expect(dialog).toContainText('second');
  // Both opens are shown, and nothing closed it.
  await expect.poll(() => modalEvents(page)).toEqual(['shown fppTestsAgain', 'shown fppTestsAgain']);
  await settled(page, 'fppTestsAgain');
  await expect(dialog).toBeVisible();
});

test('a dialog closed and then opened again after its fade opens normally', async ({ page }) => {
  await page.evaluate(() => {
    const w = window as any;
    w.DoModalDialog({ id: 'fppTestsLater', title: 'fpp-tests', body: 'first', buttons: {} });
    w.CloseModalDialog('fppTestsLater');
  });
  const dialog = page.locator('#fppTestsLater');
  await expect(dialog).toBeHidden();
  await settled(page, 'fppTestsLater');
  await watchModals(page);
  await open(page, 'fppTestsLater', 'second');
  await expect(dialog).toContainText('second');
  // The second open is shown, and the first close did not close it.
  await expect.poll(() => modalEvents(page)).toEqual(['shown fppTestsLater']);
  await settled(page, 'fppTestsLater');
  await expect(dialog).toBeVisible();
  await dialog.locator('.modal-footer button', { hasText: 'Close' }).click();
  await expect(dialog).toBeHidden();
});

test('a dialog closed after it is shown closes at once, and closing one that is not there does nothing', async ({ page }) => {
  await open(page, 'fppTestsShown', 'shown');
  const dialog = page.locator('#fppTestsShown');
  await expect(dialog).toBeVisible();
  await settled(page, 'fppTestsShown');
  await page.evaluate(() => (window as any).CloseModalDialog('fppTestsShown'));
  await expect(dialog).toBeHidden();

  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.evaluate(() => (window as any).CloseModalDialog('fppTestsNoSuchDialog'));
  // It returns at once and sets nothing off; an error from a task it queued
  // would be in by the next frame.
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => setTimeout(r))));
  expect(errors).toEqual([]);
});

test('an fppDialog closed while it is still fading in closes once it is shown', async ({ page }) => {
  // $.fn.fppDialog('close') waits for the fade, so the dialogs closed that way
  // (the If editor's Edit Condition and its evaluation popup, among others)
  // close when closed inside it.
  await page.evaluate(() => {
    const $ = (window as any).$;
    $("<div id='fppTestsJqFade'>quick</div>").appendTo('body').fppDialog({ title: 'fpp-tests', modal: true, buttons: {} });
    $('#fppTestsJqFade').fppDialog('close');
  });
  await settled(page, 'fppTestsJqFade');
  await expect(page.locator('#fppTestsJqFade')).toBeHidden({ timeout: 2000 });
});

test('an fppDialog closed after it is shown closes', async ({ page }) => {
  // The control for the test above.
  await page.evaluate(() => (window as any).$("<div id='fppTestsJqShown'>shown</div>").appendTo('body')
    .fppDialog({ title: 'fpp-tests', modal: true, buttons: {} }));
  await expect(page.locator('#fppTestsJqShown')).toBeVisible();
  await settled(page, 'fppTestsJqShown');
  await page.evaluate(() => (window as any).$('#fppTestsJqShown').fppDialog('close'));
  await expect(page.locator('#fppTestsJqShown')).toBeHidden();
});

test("a click on a dialog's header × while it is still fading in closes it once it is shown", async ({ page }) => {
  // FPP bug (~/FUTURE.md "A dialog's header × does nothing while the dialog
  // fades in"): the × (common/footer.inc, data-bs-dismiss="modal") goes
  // straight to Bootstrap, whose hide() returns while the fade-in runs, so the
  // click is dropped and the dialog stays open.  CloseModalDialog() waits for
  // the fade; the × does not use it.  Seen on the Schedule Preview, whose
  // fade-in is about half a second.
  test.fail(true, 'the header × is dropped during the fade-in (FPP bug)');
  await page.evaluate(() => {
    (window as any).DoModalDialog({ id: 'fppTestsXFade', title: 'fpp-tests', body: 'quick', buttons: {} });
    (document.querySelector('#fppTestsXFade .btn-close') as HTMLElement).click();
  });
  await settled(page, 'fppTestsXFade');
  await expect(page.locator('#fppTestsXFade')).toBeHidden({ timeout: 2000 });
});

test("a click on a dialog's header × once it is shown closes it", async ({ page }) => {
  // The control for the test above.
  await open(page, 'fppTestsXShown', 'shown');
  const dialog = page.locator('#fppTestsXShown');
  await expect(dialog).toBeVisible();
  await settled(page, 'fppTestsXShown');
  await dialog.locator('.btn-close').click();
  await expect(dialog).toBeHidden();
});
