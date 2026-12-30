import { expect, test } from './fixtures';

// Regression: ebbdf5140 (found on fpp plugin PR #339).  Warning text was the
// yellow meant for icons, --bs-warning, at about 1.6:1 on the light theme's
// white.  An icon on its own keeps that yellow, which the header needs: it is
// dark in both themes.

function luminance(css: string): number {
  const [r, g, b] = (css.match(/[\d.]+/g) || []).slice(0, 3).map(Number).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

for (const theme of ['light', 'dark']) {
  test(`warning text can be read in the ${theme} theme, and a warning icon stays yellow`, async ({ page, request }) => {
    await request.put('/api/settings/themeOverride', { data: theme });
    await page.goto('/about.php');
    await expect(page.locator('html')).toHaveAttribute('data-bs-theme', theme);
    // One element of each kind the pages use, where a page's own text goes.
    const colors = await page.evaluate(() => {
      const box = document.createElement('div');
      box.innerHTML = '<span class="text-warning">a</span><span class="fpp-text-warning">b</span>' +
        '<span class="fpp-status--warn">c</span><i class="text-warning">d</i><i class="fpp-status--warn">e</i>';
      document.querySelector('.pageContent')!.append(box);
      let behind: Element | null = box;
      const solid = (e: Element) => !/^rgba\(.*, 0\)$|transparent/.test(getComputedStyle(e).backgroundColor);
      while (behind && !solid(behind)) behind = behind.parentElement;
      return { background: getComputedStyle(behind ?? document.body).backgroundColor,
        of: [...box.children].map((e) => getComputedStyle(e).color) };
    });
    const [text, icons] = [colors.of.slice(0, 3), colors.of.slice(3)];
    for (const c of text) expect(contrast(c, colors.background), `${c} on ${colors.background}`).toBeGreaterThanOrEqual(4.5);
    expect(icons).toEqual(['rgb(255, 193, 7)', 'rgb(255, 193, 7)']);
  });
}
