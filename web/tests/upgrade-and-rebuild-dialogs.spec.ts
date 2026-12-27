import { test, expect } from './fixtures';

// Upgrading to another FPP version from the About page, and Rebuild FPP: the
// scripts that do them are answered here, so nothing is upgraded or built.

test("the upgrade's Reboot button works only once the upgrade has ended", async ({ page }) => {
  let finish!: () => void;
  const running = new Promise<void>((r) => { finish = r; });
  const asked: string[] = [];
  await page.route((u) => u.pathname === '/upgradefpp.php', async (r) => {
    asked.push(`${r.request().method()} ${new URL(r.request().url()).search}`);
    await running;
    return r.fulfill({ contentType: 'text/plain', body: 'fpp-tests: upgraded\n' });
  });
  page.on('dialog', (d) => d.accept());
  await page.goto('/about.php');
  await page.evaluate(() => { (window as any).UpgradeFPPVersion('99.9'); });
  const reboot = page.locator('#fppUpgradeCloseDialogButton');
  await expect(reboot).toBeDisabled();
  await expect.poll(() => asked).toEqual(['POST ?version=v99.9']);
  finish();
  await expect(reboot).toBeEnabled();
  await expect(page.locator('#upgradeFPPDialogText')).toHaveValue(/fpp-tests: upgraded/);
});

test('Rebuild FPP posts to the rebuild page', async ({ page }) => {
  await page.route((u) => u.pathname === '/rebuildfpp.php', (r) => r.fulfill({ contentType: 'text/html', body: `fpp-tests: ${r.request().method()}` }));
  await page.goto('/about.php');
  await page.evaluate(() => { (window as any).RebuildFPPSource(); });
  await expect(page.locator('body')).toHaveText('fpp-tests: POST');
});
