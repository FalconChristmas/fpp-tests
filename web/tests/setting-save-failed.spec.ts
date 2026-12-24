import { test, expect } from './fixtures';

// A setting the player did not save: SetSetting() (fpp.js), which every
// setting on every page is saved through, says so, leaves the page's own copy
// of the setting as it was, asks for no restart, and saves the next one.

test.beforeEach(async ({ page }) => {
  await page.route('**/api/settings/fppTests*', (route) => route.request().method() === 'PUT'
    ? route.fulfill(route.request().url().endsWith('Good') ? { json: { status: 'OK' } } : { status: 500, body: 'no' })
    : route.fallback());
  await page.goto('/index.php');
});

for (const [isBool, said] of [[null, 'Failed to save fppTestsBad setting.'], [true, 'Failed to Enable fppTestsBad.'],
  [false, 'Failed to Disable fppTestsBad.']] as const) {
  test(`a failed save says "${said}"`, async ({ page }) => {
    const flags: string[] = [];
    page.on('request', (r) => { if (r.method() === 'PUT' && /restartFlag|rebootFlag/.test(r.url())) flags.push(r.url()); });
    const after = await page.evaluate((bool) => new Promise<any>((resolve) => {
      const w = window as any;
      const seen: string[] = [];
      w.settings.fppTestsBad = 'old';
      w.SetSetting('fppTestsBad', 'new', 2, 1, false, bool, () => seen.push('bad saved'), () => seen.push('bad failed'));
      // Queued behind it: a failure must not hold up the ones after it.
      w.SetSetting('fppTestsGood', 'new', 0, 0, false, null, () => {
        seen.push('good saved');
        resolve({ seen, bad: w.settings.fppTestsBad, good: w.settings.fppTestsGood });
      });
    }), isBool);
    expect(after).toEqual({ seen: ['bad failed', 'good saved'], bad: 'old', good: 'new' });
    await expect(page.locator('.modal.show')).toContainText(said);
    expect(flags).toEqual([]);
  });
}
