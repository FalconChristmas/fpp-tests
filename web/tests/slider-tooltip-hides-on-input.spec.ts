import type { Page } from '@playwright/test';
import { test, expect } from './fixtures';

// A range slider's tooltip goes away once its value starts to move.
//
// Regression: Bootstrap placed the status page's volume tooltip on top of the
// slider, where it covered the Volume number beside it: dragging the slider,
// you could not see what you were setting it to.  InitToolTip() in fpp.js now
// hides a range input's tooltip on its first 'input' event.  fpp b25f9ec61.
//
// The volume POST is answered here, not by fppd, so the player's real volume
// is left alone (as tooltip-auto-hide.spec.ts does by focusing, not clicking).

async function openStatusPage(page: Page) {
  await page.route('**/api/system/volume', (route) =>
    route.request().method() === 'POST'
      ? route.fulfill({ status: 200, contentType: 'application/json', body: '{"status":"OK"}' })
      : route.fallback(),
  );
  await page.goto('/index.php');
  const slider = page.locator('#slider');
  test.skip((await slider.count()) === 0, 'the volume slider is turned off (disableAudioVolumeSlider)');
  await expect(slider).toBeVisible();
  return slider;
}

// Bootstrap takes the show class off to fade a tooltip out, and can leave the
// transparent element in the page, which Playwright counts as visible.
const shownTip = (page: Page) => page.locator('.tooltip.show', { hasText: 'Master volume' });

test('dragging the volume slider puts its tooltip away, uncovering the number', async ({ page }) => {
  const slider = await openStatusPage(page);
  const tip = shownTip(page);

  // The control: hovering still shows the help.
  await slider.hover();
  await expect(tip).toBeVisible();

  // Drag the thumb, holding the button down and the mouse over the slider,
  // as a user does while watching the number.
  const box = (await slider.boundingBox())!;
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + box.width * 0.5, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.3, y, { steps: 5 });

  await expect(tip, 'the tooltip while dragging').toBeHidden();
  // The number tracks the drag.
  await expect(page.locator('#volume')).toHaveText(await slider.inputValue());
  await page.mouse.up();

  // The help is still there for the next hover.
  await page.mouse.move(5, 5);
  await slider.hover();
  await expect(tip, 'the tooltip on hovering again').toBeVisible();
});

test('changing the volume slider from the keyboard puts its tooltip away', async ({ page }) => {
  const slider = await openStatusPage(page);
  const tip = shownTip(page);

  await slider.focus();
  await expect(tip).toBeVisible();
  const before = Number(await slider.inputValue());
  await slider.press(before > 0 ? 'ArrowLeft' : 'ArrowRight');
  await expect(tip, 'the tooltip after an arrow key').toBeHidden();
  await expect(page.locator('#volume')).toHaveText(await slider.inputValue());
});
