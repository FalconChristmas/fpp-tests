import { test, expect } from './fixtures';

// The Output Processors page: select rows in the table (click, Ctrl-click to
// add one, Shift-click for a range) and Delete removes the selected rows.
// The Delete button is enabled only while a row is selected.  Nothing here
// reaches the player's settings: the page's table is what is checked.

const rows = (page: import('@playwright/test').Page) => page.locator('#outputProcessorsBody > tr');
const descriptions = (page: import('@playwright/test').Page) => rows(page).locator('input.description').evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value));
// A click on the row's number cell, not on one of its inputs.
const pick = (page: import('@playwright/test').Page, n: number, modifiers: ('Control' | 'Shift')[] = []) =>
  rows(page).nth(n).locator('td').first().click({ modifiers });

test('Delete removes every selected row, and is enabled only while a row is selected', async ({ page }) => {
  // Regression: 013d37322 (#1305).  Delete removed one row by its position, and
  // Ctrl- or Shift-clicking rows to select several still deleted one.  (The
  // button's state is also kept by the table's own row-selection setup, so
  // dropping the page's mousedown handler alone does not turn that part red.)
  await page.route((u) => u.pathname.endsWith('/api/channel/output/processors'), (route) =>
    route.fulfill({ json: { outputProcessors: [] } }));
  await page.goto('/outputprocessors.php');
  await expect(page.locator('#outputProcessorsBody')).toBeAttached();
  await expect(rows(page)).toHaveCount(0);
  for (const name of ['one', 'two', 'three', 'four']) {
    await page.locator('button', { hasText: 'Add' }).first().click();
    await rows(page).last().locator('input.description').fill(name);
  }
  await expect(rows(page)).toHaveCount(4);
  const del = page.locator('#btnDelete');
  await expect(del, 'nothing selected yet').toHaveClass(/disableButtons/);

  // One row: selecting it enables Delete, selecting it again turns it off.
  await pick(page, 1);
  await expect(rows(page).nth(1)).toHaveClass(/selectedEntry/);
  await expect(del).toBeEnabled();
  await expect(del).not.toHaveClass(/disableButtons/);
  await pick(page, 1);
  await expect(rows(page).nth(1)).not.toHaveClass(/selectedEntry/);
  await expect(del).toHaveClass(/disableButtons/);
  await expect(del).toBeDisabled();

  // Two rows that are not next to each other.
  await pick(page, 0);
  await pick(page, 2, ['Control']);
  await expect(page.locator('#outputProcessorsBody > tr.selectedEntry')).toHaveCount(2);
  await del.click();
  expect(await descriptions(page), 'both selected rows go, the others stay').toEqual(['two', 'four']);
  await expect(del, 'no selection after a delete').toHaveClass(/disableButtons/);
  // The rows are renumbered.
  await expect(rows(page).locator('td:first-child')).toHaveText(['1', '2']);
});

// Four rows, not saved anywhere.
async function fourRows(page: import('@playwright/test').Page) {
  await page.route((u) => u.pathname.endsWith('/api/channel/output/processors'), (route) =>
    route.fulfill({ json: { outputProcessors: [] } }));
  await page.goto('/outputprocessors.php');
  await expect(page.locator('#outputProcessorsBody')).toBeAttached();
  for (const [i, name] of ['one', 'two', 'three', 'four'].entries()) {
    await page.locator('button', { hasText: 'Add' }).first().click();
    await expect(rows(page)).toHaveCount(i + 1);
    await rows(page).last().locator('input.description').fill(name);
  }
}

test('Delete removes the row whose field was clicked', async ({ page }) => {
  // Regression: 38ac318114 (#3467).  A click in a field turned the row blue and
  // Delete on, but Delete did nothing.
  await fourRows(page);
  await rows(page).nth(2).locator('input.description').click();
  await expect(page.locator('#btnDelete')).toBeEnabled();
  await page.locator('#btnDelete').click();
  expect(await descriptions(page)).toEqual(['one', 'two', 'four']);
  await expect(page.locator('#btnDelete')).toBeDisabled();
});

test('a click in a field of another row moves the selection there, and Delete removes that row', async ({ page }) => {
  // Regression: 38ac318114 (#3467).  Both rows were blue and Delete removed the
  // one clicked first.
  await fourRows(page);
  await pick(page, 1);
  await rows(page).nth(3).locator('input.description').click();
  await page.locator('#btnDelete').click();
  expect(await descriptions(page)).toEqual(['one', 'two', 'three']);
});

test('a click in a field of a selected row keeps the other selected rows', async ({ page }) => {
  await fourRows(page);
  await pick(page, 0);
  await pick(page, 2, ['Control']);
  await rows(page).nth(2).locator('input.description').click();
  await page.locator('#btnDelete').click();
  expect(await descriptions(page)).toEqual(['two', 'four']);
});

test('Ctrl-click in a field of another row adds that row to the selection', async ({ page }) => {
  // Regression: 38ac318114 (#3467).  The row turned blue, and Delete removed only
  // the one clicked first.
  await fourRows(page);
  await pick(page, 0);
  await rows(page).nth(2).locator('input.description').click({ modifiers: ['Control'] });
  await page.locator('#btnDelete').click();
  expect(await descriptions(page)).toEqual(['two', 'four']);
});

test('a row is selected with Tab and Space, and stays so on the way to Delete', async ({ page }) => {
  // Regression: 38ac318114 (#3467).  Rows could be selected with the mouse only.
  await fourRows(page);
  await rows(page).nth(2).locator('input.active').focus();
  await page.keyboard.press('Shift+Tab');
  await expect(rows(page).nth(2)).toBeFocused();
  await page.keyboard.press('Space');
  await expect(rows(page).nth(2)).toHaveClass(/selectedEntry/);
  await expect(page.locator('#btnDelete')).toBeEnabled();
  // Space in a field is a space, and moving through other rows selects nothing.
  await rows(page).nth(0).locator('input.description').focus();
  await page.keyboard.press('End');
  await page.keyboard.press('Space');
  await expect(page.locator('#outputProcessorsBody > tr.selectedEntry')).toHaveCount(1);
  await page.locator('#btnDelete').focus();
  await page.keyboard.press('Enter');
  expect(await descriptions(page)).toEqual(['one ', 'two', 'four']);
});

test('Delete is disabled once Save has filled the table again', async ({ page }) => {
  // Regression: 38ac318114 (#3467).  The selection was gone, and Delete stayed
  // enabled and did nothing.
  const saved = { outputProcessors: ['one', 'two'].map((description, i) => (
    { type: 'Set Value', active: 1, description, start: 1 + i, count: 1, value: 255 })) };
  // Save is answered with what it sent, as the player does.
  await page.route((u) => u.pathname.endsWith('/api/channel/output/processors'), (route) =>
    route.fulfill({ json: route.request().method() === 'POST' ? JSON.parse(route.request().postData()!) : saved }));
  await page.goto('/outputprocessors.php');
  await expect(rows(page)).toHaveCount(2);
  await rows(page).nth(1).locator('input.description').click();
  await expect(page.locator('#btnDelete')).toBeEnabled();
  await page.locator('input[value="Save"]').click();
  await expect(page.locator('.jGrowl-notification', { hasText: 'Output Processors Table saved' })).toBeVisible();
  await expect(page.locator('#outputProcessorsBody > tr.selectedEntry')).toHaveCount(0);
  await expect(page.locator('#btnDelete')).toBeDisabled();
  expect(await descriptions(page)).toEqual(['one', 'two']);

  // The new rows are selected and deleted like the ones before.
  await rows(page).nth(0).locator('input.description').click();
  await expect(page.locator('#btnDelete')).toBeEnabled();
  await page.locator('#btnDelete').click();
  expect(await descriptions(page)).toEqual(['two']);
});
