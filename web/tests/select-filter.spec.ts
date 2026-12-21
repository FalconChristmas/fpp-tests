import { test, expect } from './fixtures';
import type { Locator, Page } from '@playwright/test';

// A filter box for FPP's long dropdowns (www/js/fpp-select-filter.js): a
// single-choice <select> with 15 or more options opens a panel with a text box
// that narrows the list, in place of the browser's own list. The real <select>
// is never changed, so every page that reads it keeps working.

const panel = (page: Page) => page.locator('.fpp-select-filter');
const rows = (page: Page) => panel(page).locator('.fpp-select-filter-option');
const pad = (n: number) => String(n).padStart(3, '0');
const FILLER = (n: number) => Array.from({ length: n }, (_, i) => `Filler ${pad(i + 1)}`);

// 455 synthetic models, the size of a big show's list; Display Testing builds Model Name from it.
async function mockModels(page: Page, n = 455) {
  await page.route(/\/api\/models$/, (r) => r.fulfill({ json: Array.from({ length: n }, (_, i) => ({
    Name: `Synthetic Model ${pad(i + 1)}`, StartChannel: 1 + i * 150, ChannelCount: 150, StringCount: 1 })) }));
}
// A dropdown of our own on a quiet page: option labels in order, plus attributes.
// Fixed below FPP's header bar and above its content card (z-index): prepended
// to <body> it would sit under the header or the card, which intercept every
// click on it.
async function probeSelect(page: Page, labels: string[], attrs: Record<string, string> = {}) {
  await page.goto('/about.php');
  await page.evaluate(([labels, attrs]) => {
    const s = document.createElement('select'); s.id = 'probe';
    s.style.cssText = 'position: fixed; top: 200px; left: 24px; width: 220px; z-index: 500;';
    for (const [k, v] of Object.entries(attrs)) s.setAttribute(k, v);
    for (const l of labels) { const o = document.createElement('option'); o.value = l; o.textContent = l; s.append(o); }
    document.body.prepend(s);
  }, [labels, attrs] as const);
  return page.locator('#probe');
}

test('Model Name: open, narrow by every word in any case and order, pick; FPP\'s own handler runs and the real options are untouched', async ({ page }) => {
  await mockModels(page); await page.goto('/testing.php');
  const select = page.locator('#modelName');
  await expect(select.locator('option')).toHaveCount(457);                   // 455 models + the 2 built-in rows
  const before = await select.evaluate((s: HTMLSelectElement) => [...s.options].map((o) => `${o.value}|${o.text}`));
  await select.click();
  await expect(panel(page)).toBeVisible();
  await expect(panel(page).locator('.fpp-select-filter-input')).toBeFocused();
  await expect(rows(page)).toHaveCount(457);
  await panel(page).locator('.fpp-select-filter-input').fill('120 MODEL');
  await expect(rows(page)).toHaveText(['Synthetic Model 120']);
  await expect(panel(page).locator('.fpp-select-filter-count')).toHaveText('1 of 457');
  await rows(page).first().click();
  await expect(panel(page)).toBeHidden();
  await expect(select).toHaveValue('119');
  await expect(page.locator('#testModeStartChannel')).toHaveValue('17851');   // onChange=UpdateStartEndFromModel ran
  expect(await select.evaluate((s: HTMLSelectElement) => [...s.options].map((o) => `${o.value}|${o.text}`))).toEqual(before);
});

test('Esc and an outside click close with no change; the outside click is swallowed; a second press on the dropdown closes it', async ({ page }) => {
  const select = await probeSelect(page, FILLER(20));
  await page.evaluate(() => { const b = document.createElement('button'); b.id = 'trap'; b.style.cssText = 'position: fixed; top: 200px; left: 400px; z-index: 500;'; b.onclick = () => ((window as any).trapClicks = ((window as any).trapClicks ?? 0) + 1); b.textContent = 'trap'; document.body.prepend(b); });
  await select.click(); await expect(panel(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel(page)).toBeHidden(); await expect(select).toBeFocused(); await expect(select).toHaveValue('Filler 001');
  await select.click(); await page.locator('#trap').click();
  await expect(panel(page)).toBeHidden();
  expect(await page.evaluate(() => (window as any).trapClicks ?? 0)).toBe(0);
  await select.click(); await select.click();
  await expect(panel(page)).toBeHidden();
});

test('a pick selects by index and fires input then change, bubbling; picking the current option fires nothing', async ({ page }) => {
  const select = await probeSelect(page, ['Same', ...FILLER(18), 'Same']);   // two options with one value
  await page.evaluate(() => { (window as any).seen = []; for (const t of ['input', 'change']) document.addEventListener(t, (e) => (window as any).seen.push(e.type)); });
  await select.click(); await rows(page).last().click();
  await expect(select).toHaveJSProperty('selectedIndex', 19);
  expect(await page.evaluate(() => (window as any).seen)).toEqual(['input', 'change']);
  await select.click(); await rows(page).last().click();                     // already selected
  expect(await page.evaluate(() => (window as any).seen)).toEqual(['input', 'change']);
  await expect(panel(page)).toBeHidden();
});

test('the panel\'s own scroll keeps it open; the page\'s scroll closes it', async ({ page }) => {
  const select = await probeSelect(page, FILLER(300));
  await page.evaluate(() => { document.body.style.minHeight = '3000px'; });
  await select.click();
  const list = panel(page).locator('.fpp-select-filter-list');
  await list.hover(); await page.mouse.wheel(0, 400);
  await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await expect(panel(page)).toBeVisible();
  const vp = page.viewportSize()!; await page.mouse.move(vp.width - 5, vp.height - 5); await page.mouse.wheel(0, 400);
  await expect(panel(page)).toBeHidden();
});

test('typed text and labels are literal: regex and HTML characters match as text and never become markup', async ({ page }) => {
  const select = await probeSelect(page, ['Tree (Left) [old]', 'A <b>bold</b> & co', ...FILLER(18)]);
  await select.click();
  const box = panel(page).locator('.fpp-select-filter-input');
  await box.fill('(left');  await expect(rows(page)).toHaveText(['Tree (Left) [old]']);
  await box.fill('[old]');  await expect(rows(page)).toHaveText(['Tree (Left) [old]']);
  await box.fill('<b>');    await expect(rows(page)).toHaveText(['A <b>bold</b> & co']);
  await expect(panel(page).locator('b')).toHaveCount(0);                     // shown as text, never parsed
  await box.fill('\\');     await expect(rows(page)).toHaveCount(0);
});

test('a blank-label row stays visible and pickable; nothing chosen opens cleanly', async ({ page }) => {
  const select = await probeSelect(page, ['', ...FILLER(19)]);
  await select.evaluate((s: HTMLSelectElement) => { s.selectedIndex = -1; });
  await select.click();
  await expect(panel(page).locator('.fpp-select-filter-option.active')).toHaveCount(0);
  expect((await rows(page).first().boundingBox())!.height).toBeGreaterThan(16);
  await rows(page).first().click();
  await expect(select).toHaveJSProperty('selectedIndex', 0);
  await expect(select).toHaveValue('');
});

test('a window resize closes the panel, which would otherwise be left where the dropdown was', async ({ page }) => {
  const select = await probeSelect(page, FILLER(20));
  await select.click(); await expect(panel(page)).toBeVisible();
  await page.setViewportSize({ width: 1500, height: 900 });
  await expect(panel(page)).toBeHidden();
});

test('the current choice is highlighted and scrolled into view', async ({ page }) => {
  const select = await probeSelect(page, FILLER(300));
  await select.selectOption('Filler 250'); await select.click();
  const current = panel(page).locator('.fpp-select-filter-option.active');
  await expect(current).toHaveText('Filler 250'); await expect(current).toBeInViewport();
});

test('Space, Alt+ArrowDown and F4 open the panel on a focused dropdown; Esc closes it and returns focus', async ({ page }) => {
  for (const key of ['Space', 'Alt+ArrowDown', 'F4']) {
    const select = await probeSelect(page, FILLER(20)); await select.focus();
    await page.keyboard.press(key);
    await expect(panel(page)).toBeVisible();
    await page.keyboard.press('Escape'); await expect(panel(page)).toBeHidden(); await expect(select).toBeFocused();
  }
});

test.describe('Model Name from the keyboard', () => {
  let select: Locator;
  let active: Locator;
  test.beforeEach(async ({ page }) => {
    await mockModels(page); await page.goto('/testing.php');
    select = page.locator('#modelName');
    active = panel(page).locator('.fpp-select-filter-option.active');
  });

  test('arrows, Home, End and PageDown move the highlight; Enter picks it', async ({ page }) => {
    await select.click();
    await expect(active).toHaveText('-- All Local Channels --');
    await page.keyboard.press('ArrowDown'); await page.keyboard.press('ArrowDown');
    await expect(active).toHaveText('Synthetic Model 001');
    await page.keyboard.press('End');  await expect(active).toHaveText('Synthetic Model 455');
    await page.keyboard.press('Home'); await expect(active).toHaveText('-- All Local Channels --');
    await page.keyboard.press('PageDown');
    const at = await rows(page).evaluateAll((els) => els.findIndex((e) => e.classList.contains('active')));
    expect(at).toBeGreaterThan(1); expect(at).toBeLessThan(456);
    await page.keyboard.press('Home'); await page.keyboard.press('ArrowDown'); await page.keyboard.press('ArrowDown'); await page.keyboard.press('Enter');
    await expect(panel(page)).toBeHidden(); await expect(select).toHaveValue('0');
    await expect(page.locator('#testModeStartChannel')).toHaveValue('1');
  });

  test('typing highlights the first match; Enter picks it', async ({ page }) => {
    await select.click(); await panel(page).locator('.fpp-select-filter-input').fill('synthetic model 300');
    await expect(active).toHaveText('Synthetic Model 300');
    await page.keyboard.press('Enter'); await expect(select).toHaveValue('299');
  });

  test('Tab closes the panel with no change and focus moves on', async ({ page }) => {
    const was = await select.inputValue();
    await select.click(); await page.keyboard.press('Tab');
    await expect(panel(page)).toBeHidden(); await expect(select).toHaveValue(was); await expect(select).not.toBeFocused();
  });
});
