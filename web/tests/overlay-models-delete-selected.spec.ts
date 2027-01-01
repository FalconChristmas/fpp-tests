import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';

// Pixel Overlay Models: Delete removes the rows that are shown as selected,
// whether the row, one of its fields or the keyboard selected them.  Nothing
// here saves: the page's table is what is checked.

const rows = (page: Page) => page.locator('#channelMemMaps > tbody > tr');
const names = (page: Page) => rows(page).locator('input.blk').evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value));

// The models named in fromXLights count as xLights' own.
async function open(page: Page, fromXLights: string[] = []) {
  await page.route((u) => u.pathname === '/api/overlays/models', (route) => route.fulfill({
    json: ['one', 'two', 'three', 'four'].map((Name, i) => ({ Name, Type: 'Channel', StartChannel: 1 + i * 30,
      ChannelCount: 30, ChannelCountPerNode: 3, Orientation: 'horizontal', StartCorner: 'TL', StringCount: 1,
      StrandsPerString: 1, autoCreated: false, xLights: fromXLights.includes(Name) })) }));
  await page.goto('/pixeloverlaymodels.php');
  await expect(rows(page)).toHaveCount(4);
}

test('Delete removes the model whose field was clicked', async ({ page }) => {
  // Regression: 38ac318114 (#3467).  A click in a field turned the row blue and
  // Delete on, but Delete did nothing.
  await open(page);
  await rows(page).nth(2).locator('input.blk').click();
  await expect(page.locator('#btnDelete')).toBeEnabled();
  await page.locator('#btnDelete').click();
  expect(await names(page)).toEqual(['one', 'two', 'four']);
  await expect(page.locator('#btnDelete')).toBeDisabled();
});

test('a click in a field of another model moves the selection there, and Delete removes that model', async ({ page }) => {
  // Regression: 38ac318114 (#3467).  Both rows were blue and Delete removed the
  // one clicked first.
  await open(page);
  await rows(page).nth(1).locator('td').first().click();
  await rows(page).nth(3).locator('input.blk').click();
  await page.locator('#btnDelete').click();
  expect(await names(page)).toEqual(['one', 'two', 'three']);
});

test('a model is selected with Tab and Space, and Delete removes it', async ({ page }) => {
  // Regression: 38ac318114 (#3467).  Rows could be selected with the mouse only.
  await open(page);
  await rows(page).nth(1).locator('input.blk').focus();
  await page.keyboard.press('Shift+Tab');
  await expect(rows(page).nth(1)).toBeFocused();
  await page.keyboard.press('Space');
  await page.locator('#btnDelete').focus();
  await page.keyboard.press('Enter');
  expect(await names(page)).toEqual(['one', 'three', 'four']);
});

test('models are still put in another order by dragging', async ({ page }) => {
  // The order comes from the same set-up as the selection did.
  await open(page);
  const from = (await rows(page).nth(3).locator('.rowGrip').boundingBox())!;
  const to = (await rows(page).nth(0).boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2, from.y - 20, { steps: 5 });
  await page.mouse.move(from.x + from.width / 2, to.y - 5, { steps: 10 });
  await page.mouse.up();
  await expect.poll(() => names(page)).toEqual(['four', 'one', 'two', 'three']);
});

test('Delete is disabled when Delete xLights Generated took the selected model', async ({ page }) => {
  // Regression: 38ac318114 (#3467).  Delete stayed enabled and did nothing.
  await open(page, ['two', 'four']);
  await rows(page).nth(1).locator('input.blk').click();
  await expect(page.locator('#btnDelete')).toBeEnabled();
  await page.locator('#btnDeleteXlights').click();
  expect(await names(page)).toEqual(['one', 'three']);
  await expect(page.locator('#btnDelete')).toBeDisabled();
});

test('Delete xLights Generated leaves another selected model selected, and Delete on', async ({ page }) => {
  await open(page, ['two', 'four']);
  await rows(page).nth(1).locator('input.blk').click();
  await rows(page).nth(2).locator('input.blk').click({ modifiers: ['Control'] });
  await page.locator('#btnDeleteXlights').click();
  expect(await names(page)).toEqual(['one', 'three']);
  await expect(page.locator('#btnDelete')).toBeEnabled();
  await page.locator('#btnDelete').click();
  expect(await names(page)).toEqual(['one']);
  await expect(page.locator('#btnDelete')).toBeDisabled();
});

test('picking from a list in a row keeps the row selected, with what Firefox sends', async ({ page }) => {
  // Regression: 7178b9afa (#3470).  When an option is picked with the mouse, Firefox sends
  // a mousedown on the option itself.  That counted as a click on the row: the
  // row lost its selection, and Delete left it behind.  Chromium sends none, so
  // it is sent here.
  await open(page);
  await rows(page).nth(1).locator('input.blk').click();
  await rows(page).nth(2).locator('input.blk').click({ modifiers: ['Control'] });
  await rows(page).nth(2).locator('select option').first().dispatchEvent('mousedown', { bubbles: true });
  await expect(page.locator('#channelMemMaps > tbody > tr.selectedEntry')).toHaveCount(2);
  await page.locator('#btnDelete').click();
  expect(await names(page)).toEqual(['one', 'four']);
});

test('only models that can be selected are reached with Tab', async ({ page }) => {
  // Regression: 335d9f2cc (#3470).  The rows of the models that the outputs create were
  // reached too, but they cannot be selected: Space scrolled the page.
  await page.route((u) => u.pathname === '/api/overlays/models', (route) => route.fulfill({
    json: [false, true].map((autoCreated, i) => ({ Name: autoCreated ? 'auto' : 'own', Type: 'Channel',
      StartChannel: 1 + i * 30, ChannelCount: 30, ChannelCountPerNode: 3, Orientation: 'horizontal', StartCorner: 'TL',
      StringCount: 1, StrandsPerString: 1, autoCreated })) }));
  await page.goto('/pixeloverlaymodels.php');
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page).first()).toHaveAttribute('tabindex', '0');
  const auto = page.locator('#channelMemMapsAutoCreate > tbody > tr');
  await expect(auto).toHaveCount(1);
  await expect(auto.first()).not.toHaveAttribute('tabindex');
});
