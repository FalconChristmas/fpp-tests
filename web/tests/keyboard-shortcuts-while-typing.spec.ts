import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';

// Which key presses fpp.js takes for a saved shortcut, a default (F8 opens the
// Diagnostic Report) or nothing, and which combinations the editor
// (Settings -> UI -> Keyboard Shortcuts) saves.  keyboard-shortcuts.spec.ts
// has what a shortcut then does.

const VOLUME = (n: string, key: string) => ({ key, action: 'command', command: 'Volume Set', args: [n] });

async function open(page: Page, bindings: string) {
  const sent: string[] = [];
  await page.route('**/api/command', (route) => {
    sent.push(route.request().postDataJSON().args[0]);
    return route.fulfill({ json: { status: 'OK' } });
  });
  await page.goto('/about.php');
  await page.waitForFunction(() => document.readyState === 'complete');
  await page.evaluate((b) => {
    (window as any).settings.keyBindings = b;
    $('<input id="fppTestsField">').prependTo('.mainContainer');
  }, bindings);
  // $ is the page's jQuery.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  return sent;
}
declare const $: any;

test('a stored shortcut without Ctrl or Alt runs, but never while a field is being typed in', async ({ page }) => {
  const sent = await open(page, JSON.stringify([VOLUME('1', 'K'), VOLUME('2', 'Space'), VOLUME('3', 'Shift+ArrowDown'), VOLUME('4', 'Ctrl+Alt+K')]));
  await page.keyboard.press('k');
  await page.keyboard.press('Space');
  await page.keyboard.press('Shift+ArrowDown');
  await expect.poll(() => sent).toEqual(['1', '2', '3']);

  await page.locator('#fppTestsField').focus();
  await page.keyboard.type('k k');
  await expect(page.locator('#fppTestsField')).toHaveValue('k k');
  // One with Ctrl or Alt still works there, and shows the others had their turn.
  await page.keyboard.press('Control+Alt+k');
  await expect.poll(() => sent).toEqual(['1', '2', '3', '4']);
});

test('keys with the Meta key, and a damaged or empty list of shortcuts, leave the page as it was', async ({ page }) => {
  const sent = await open(page, JSON.stringify([VOLUME('1', 'K'), VOLUME('2', 'L')]));
  await page.keyboard.press('Meta+k');
  await page.keyboard.press('l');
  await expect.poll(() => sent).toEqual(['2']);
  for (const damaged of ['[{"key":"L"', '', '{"key":"L"}']) {
    await page.evaluate((b) => { (window as any).settings.keyBindings = b; }, damaged);
    await page.keyboard.press('l');
  }
  expect(sent).toEqual(['2']);
  // The default still works without them.
  await page.keyboard.press('F2');
  await expect(page).toHaveURL(/\/settings\.php/);
});

test('F8 opens the Diagnostic Report, and is left alone while typing', async ({ page }) => {
  await open(page, '');
  await page.locator('#fppTestsField').focus();
  await page.keyboard.press('F8');
  await page.locator('#fppTestsField').blur();
  await expect(page.locator('#errorReportDialog')).toHaveCount(0);
  await page.keyboard.press('F8');
  await expect(page.locator('#errorReportDialog')).toBeVisible();
});

test('the editor records the keys pressed, and saves none that would fire while typing', async ({ page, request }) => {
  await request.put('/api/settings/uiLevel', { data: '1' });
  try {
    await page.goto('/settings.php#settings-ui');
    await page.locator('#keyBindingsOpenBtn').click();
    await page.locator('#keyBindingsAddBtn').click();
    const saves: string[] = [];
    await page.route('**/api/settings/keyBindings', (route) => {
      if (route.request().method() !== 'PUT') return route.fallback();
      saves.push(route.request().postData() ?? '');
      return route.fulfill({ json: { status: 'OK' } });
    });
    const row = page.locator('#keyBindingsBody tr').first();
    const keys = row.locator('.keyBindingsKey');
    await row.locator('.keyBindingsType').selectOption('page');
    await row.locator('.keyBindingsPage').selectOption('about.php');

    const error = page.locator('.modal.show', { hasText: 'Plain letters would fire while typing' });
    for (const [press, recorded] of [['k', 'K'], ['Shift+k', 'Shift+K'], ['Space', 'Space']]) {
      await keys.click();
      await page.keyboard.press(press);
      await expect(keys).toHaveValue(recorded);
      await page.locator('#keyBindingsSaveBtn').click();
      await expect(error).toBeVisible();
      await error.locator('.modal-footer button').first().click();
      await expect(error).toHaveCount(0);
    }
    expect(saves).toEqual([]);

    for (const [press, recorded] of [['Alt+k', 'Alt+K'], ['F9', 'F9'], ['Control+Alt+PageUp', 'Ctrl+Alt+PageUp']]) {
      await keys.click();
      await page.keyboard.press(press);
      await expect(keys).toHaveValue(recorded);
      await page.locator('#keyBindingsSaveBtn').click();
      await expect(page.locator('#keyBindingsSaveStatus')).toHaveText('Saved.');
      expect(JSON.parse(saves.pop()!)).toEqual([{ key: recorded, action: 'page', page: 'about.php' }]);
    }
  } finally {
    await request.put('/api/settings/uiLevel', { data: '0' });
  }
});
