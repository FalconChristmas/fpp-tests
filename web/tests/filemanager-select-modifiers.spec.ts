import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container, inPlayer } from './container';

// The File Manager's row selection: a plain click selects only that row,
// and Ctrl-click (Cmd-click on a Mac, as the help page says) adds a row.
// Regression: ffc8e9ca9.  The handler only looked at ctrlKey, so Cmd-click
// replaced the selection instead of adding to it.

test.skip(!container, 'seeds files inside the run-web.sh container');

const DIR = '/home/fpp/media/music';
const P = 'fpp-tests-selmod-';
const FILES = [`${P}a.mp3`, `${P}b.mp3`, `${P}c.mp3`];

function row(page: Page, name: string) {
  return page.locator('#tblMusic tbody tr').filter({ has: page.locator('td:first-child', { hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }) });
}

async function selected(page: Page): Promise<string[]> {
  return (await page.locator('#tblMusic tr.selectedEntry td:first-child').allTextContents()).sort();
}

test.beforeEach(() => {
  for (const f of FILES) inPlayer('sh', '-c', 'echo x > "$1"', 'sh', `${DIR}/${f}`);
});

test.afterEach(() => {
  inPlayer('sh', '-c', `rm -f ${DIR}/${P}*`);
});

for (const key of ['Control', 'Meta'] as const) {
  test(`${key}-click adds a row to the selection, and a plain click starts it over`, async ({ page }) => {
    await page.goto('/filemanager.php#tab-audio');
    await page.locator('#tab-audio-tab').click();
    await expect(row(page, FILES[2])).toHaveCount(1);

    await row(page, FILES[0]).click();
    await row(page, FILES[1]).click({ modifiers: [key] });
    await row(page, FILES[2]).click({ modifiers: [key] });
    await expect(page.locator('#tblMusic tr.selectedEntry')).toHaveCount(3);
    expect(await selected(page)).toEqual([...FILES].sort());

    await row(page, FILES[1]).click();
    // A click on a selected row unselects it (the handler's toggle).
    await expect(page.locator('#tblMusic tr.selectedEntry')).toHaveCount(2);
    await row(page, FILES[1]).click();
    await expect(page.locator('#tblMusic tr.selectedEntry')).toHaveCount(1);
    expect(await selected(page)).toEqual([FILES[1]]);
  });
}
