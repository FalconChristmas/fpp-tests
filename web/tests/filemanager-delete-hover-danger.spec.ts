import { test, expect } from './fixtures';
import type { Locator, Page } from '@playwright/test';
import { container, inPlayer } from './container';

// The File Manager's Delete buttons: styled like the other action buttons
// until hovered, and only an enabled one turns the danger colour.

test.skip(!container, 'seeds files inside the run-web.sh container');

const MEDIA = '/home/fpp/media';
const bg = (l: Locator) => l.evaluate((e) => getComputedStyle(e).backgroundColor);

test('a File Manager Delete button turns red only while hovered, and never while disabled', async ({ page }) => {
  // Regression: 6d42b649a.  Delete buttons were btn-outline-danger, red all
  // the time and standing out on the page.  They now take btn-hover-danger
  // (via data-btn-enabled-class, so a disabled one never gets it) and show
  // the danger colour only on hover.
  inPlayer('sh', '-c', `echo x > ${MEDIA}/sequences/fpp-tests-hoverdel.fseq`);
  try {
    // No #tab-sequence: it is the tab shown anyway, and with a hash the browser
    // and the page's scrollToTop() both smooth-scroll the page as it loads,
    // which can take the button out from under the pointer.
    await page.goto(`/filemanager.php?fpp-tests=${Date.now()}`);
    await page.waitForLoadState('load');
    await page.locator('#tab-sequence-tab').click();
    const pane = page.locator('#tab-sequence');
    const fileRow = pane.locator('#tblSequences tbody tr', { hasText: 'fpp-tests-hoverdel.fseq' });
    await expect(fileRow).toBeVisible();
    const del = pane.locator('input[value="Delete"]');
    const other = pane.locator('input[value="Download"]');

    // Nothing selected: disabled, no hover class, and hovering it stays plain.
    await expect(del).toHaveClass(/disableButtons/);
    await expect(del).not.toHaveClass(/btn-hover-danger/);
    const plain = await bg(other);
    await del.hover({ force: true });
    // The page has drawn two frames with the pointer there (a disabled button
    // takes no pointer events, so it is never :hover itself), and any colour
    // transition the move started has run its course.
    await del.evaluate((e) => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await del.evaluate((e) => Promise.all(e.getAnimations().map((a) => a.finished)));
    expect(await bg(del), 'a disabled Delete hovered').toBe(plain);

    await fileRow.click();
    await expect(del).toHaveClass(/btn-hover-danger/);
    await expect(del).not.toHaveClass(/disableButtons/);
    await page.mouse.move(5, 5);
    // At rest it looks like the other action buttons, not red.
    await expect(other).not.toHaveClass(/disableButtons/);
    await expect.poll(async () => (await bg(del)) === (await bg(other)), { message: 'Delete at rest matches Download' }).toBe(true);
    const danger = await page.evaluate(() => {
      const p = document.createElement('i');
      p.style.color = 'var(--bs-danger)';
      document.body.appendChild(p);
      const c = getComputedStyle(p).color;
      p.remove();
      return c;
    });
    expect(await bg(del)).not.toBe(danger);
    // Hovered again on each try: the page can still move under the pointer.
    await expect(async () => {
      await del.hover({ timeout: 2000 });
      await expect.poll(() => bg(del), { message: 'an enabled Delete hovered', timeout: 1000 }).toBe(danger);
    }).toPass({ timeout: 10_000 });
    await page.mouse.move(5, 5);
    await expect.poll(async () => (await bg(del)) === (await bg(other))).toBe(true);
  } finally {
    inPlayer('sh', '-c', `rm -f ${MEDIA}/sequences/fpp-tests-hoverdel.fseq`);
  }
});
