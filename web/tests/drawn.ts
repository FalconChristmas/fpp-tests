import { expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

// Laid out with its fonts and with what its requests brought.
export async function drawn(page: Page) {
  await page.waitForFunction(() => !(window as any).jQuery || (window as any).jQuery.active === 0);
  await page.evaluate(() => document.fonts.ready.then(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))));
}

// Each list on show has room for the text of what is chosen in it.
export async function showTheirValue(lists: Locator) {
  await drawn(lists.page());
  const cut = await lists.evaluateAll((all: HTMLSelectElement[]) => all.filter((e) => e.getClientRects().length).map((e) => {
    const s = getComputedStyle(e);
    const c = document.createElement('canvas').getContext('2d')!;
    c.font = s.font;
    const text = e.selectedOptions[0].text;
    return [text, Math.round(c.measureText(text).width - (e.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight)))] as const;
  }).filter(([, over]) => over > 0));
  expect(cut, 'values that don\'t fit, and by how many px').toEqual([]);
}
