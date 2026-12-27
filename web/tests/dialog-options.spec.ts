import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';

// The options of fpp.js's two ways to open a dialog, DoModalDialog() and
// $(...).fppDialog(): what a page of FPP's or a plugin's asks for is what the
// user gets.  dialog-close-during-fade.spec.ts has closing them.

declare const $: any;

async function open(page: Page) {
  await page.goto('/about.php');
  await page.waitForFunction(() => document.readyState === 'complete');
}
const shown = (page: Page, id: string) => page.waitForFunction((i) => {
  const m = (window as any).bootstrap.Modal.getInstance(document.getElementById(i));
  return m && m._isShown && !m._isTransitioning;
}, id);
async function closed(page: Page, id: string) {
  await expect(page.locator(`#${id}`)).toBeHidden();
  await expect(page.locator('.modal-backdrop')).toHaveCount(0);
}

test('DoModalDialog takes elements for its title and body, styles its buttons and focuses what it is told to', async ({ page }) => {
  await open(page);
  await page.evaluate(() => {
    (window as any).DoModalDialog({
      id: 'fppTestsDialog',
      title: $('<b>fpp-tests title</b>'),
      body: $('<div class="hidden"><input id="fppTestsIn"></div>'),
      focus: () => 'fppTestsIn',
    });
  });
  await shown(page, 'fppTestsDialog');
  const dlg = page.locator('#fppTestsDialog');
  await expect(dlg.locator('.modal-title b')).toHaveText('fpp-tests title');
  await expect(page.locator('#fppTestsIn')).toBeFocused();
  await expect(dlg.locator('.modal-footer')).toHaveCount(0);
  await page.evaluate(() => (window as any).CloseModalDialog('fppTestsDialog'));
  await closed(page, 'fppTestsDialog');

  // The same dialog again, now with a button: it had no footer to put it in.
  await page.evaluate(() => {
    (window as any).DoModalDialog({
      id: 'fppTestsDialog', title: 'again', body: 'text',
      buttons: { Go: { id: 'fppTestsGo', text: 'Go on', style: 'opacity: 0.5', click: () => { (window as any).fppTestsWent = true; } } },
    });
  });
  await shown(page, 'fppTestsDialog');
  const go = dlg.locator('.modal-footer #fppTestsGo');
  await expect(go).toHaveText('Go on');
  await expect(go).toHaveCSS('opacity', '0.5');
  await go.click();
  expect(await page.evaluate(() => (window as any).fppTestsWent)).toBe(true);
});

test('fppDialog sizes a dialog by its width and height', async ({ page }) => {
  await open(page);
  for (const [width, cls] of [[300, 'modal-sm'], [450, ''], [600, 'modal-lg'], [900, 'modal-xl'], [1200, 'modal-xxl']] as [number, string][]) {
    const got = await page.evaluate((width) => {
      const d = $('<div>old</div>').appendTo('body');
      d.fppDialog({ title: 't', width, height: '100%' });
      const out = {
        size: d.find('.modal-dialog').attr('class').split(/\s+/).filter((c: string) => /^modal-(sm|lg|xl|xxl)$/.test(c)).join(' '),
        body: d.find('.modal-body').html(), full: /100vh/.test(d.find('.modal-body')[0].style.height),
      };
      d.addClass('fpp-tests-sized');
      return out;
    }, width);
    expect(got).toEqual({ size: cls, body: 'old', full: true });
    await page.waitForFunction(() => {
      const m = (window as any).bootstrap.Modal.getInstance(document.querySelector('.fpp-tests-sized'));
      return m && m._isShown && !m._isTransitioning;
    });
    await page.evaluate(() => { $('.fpp-tests-sized').fppDialog('close'); });
    await expect(page.locator('.fpp-tests-sized')).toBeHidden();
    await page.evaluate(() => { $('.fpp-tests-sized').remove(); });
  }
});

test("fppDialog's content option fills the dialog", async ({ page }) => {
  test.fail(true, 'wrapInner() puts a copy of $dialogBody in the page, and the content goes into the original (FUTURE.md)');
  await open(page);
  await page.evaluate(() => {
    $('<div id="fppTestsDialog">old</div>').appendTo('body').fppDialog({ title: 't', content: '<i>fpp-tests content</i>' });
  });
  await shown(page, 'fppTestsDialog');
  await expect(page.locator('#fppTestsDialog .modal-body')).toHaveText('fpp-tests content', { timeout: 2000 });
});

test('an fppDialog opened again with buttons in place of its footer has the buttons, and they work', async ({ page }) => {
  await open(page);
  await page.evaluate(() => {
    $('<div id="fppTestsDialog">text</div>').appendTo('body').fppDialog({ title: 'one', footer: '<u>foot</u>' });
  });
  await shown(page, 'fppTestsDialog');
  const footer = page.locator('#fppTestsDialog .modal-footer');
  await expect(footer.locator('u')).toHaveText('foot');
  await page.evaluate(() => { $('#fppTestsDialog').fppDialog('close'); });
  await closed(page, 'fppTestsDialog');

  await page.evaluate(() => {
    $('#fppTestsDialog').fppDialog({ title: 'two', buttons: { Yes: { text: 'Yes, do', click: () => { (window as any).fppTestsWent = 1; } } } });
  });
  await shown(page, 'fppTestsDialog');
  await expect(page.locator('#fppTestsDialog .modal-title')).toHaveText('two');
  await expect(footer).toHaveText('Yes, do');
  await footer.locator('button').click();
  expect(await page.evaluate(() => (window as any).fppTestsWent)).toBe(1);
});

test("a no-close fppDialog stays up when the page behind it is clicked", async ({ page }) => {
  await open(page);
  for (const [dialogClass, stays] of [['no-close', true], ['', false]] as [string, boolean][]) {
    await page.evaluate((dialogClass) => {
      $('#fppTestsDialog').remove();
      $('<div id="fppTestsDialog">text</div>').appendTo('body').fppDialog({ title: 't', dialogClass });
    }, dialogClass);
    await shown(page, 'fppTestsDialog');
    await page.mouse.click(5, 500);
    if (stays) {
      // It nudges instead of closing.
      await shown(page, 'fppTestsDialog');
      await expect(page.locator('#fppTestsDialog')).toBeVisible();
      const same = await page.evaluate(() => {
        const d = $('#fppTestsDialog');
        return d.fppDialog('option', 'title', 'x')[0] === d[0] && d.fppDialog('enableClose').hasClass('no-close') === false;
      });
      expect(same, 'the older options are still accepted, and the dialog given back').toBe(true);
      await page.evaluate(() => { $('#fppTestsDialog').fppDialog('close'); });
    }
    await closed(page, 'fppTestsDialog');
  }
});
