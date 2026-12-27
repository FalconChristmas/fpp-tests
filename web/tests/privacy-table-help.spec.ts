import { test, expect } from './fixtures';
import { container } from './container';
import { keepingSettings, setSettingInFile } from './privacy-helpers';
import { settingInFile } from './settings-file';

// Settings > Privacy's table (js/fpp-privacy-table.js): what each row's help
// says, and the buttons that answer every row at once.  The rows themselves
// are in privacy-table.spec.ts.

test.skip(!container, 'sets settings in the run-web.sh container');

test("a privacy row's help explains that row", async ({ page }) => {
  await keepingSettings(async () => {
    // The row for the contact address is there only when crash reports are sent.
    setSettingInFile('ShareCrashData', '1');
    await page.goto('/settings.php#settings-privacy');
    const table = page.locator('#settings-privacy #privacyTable');
    await expect(table).toBeVisible();
    const help = await page.evaluate(() => (window as any).fppPrivacyTable.cfg.help);
    const said: string[] = [];
    for (const row of ['stats', 'crash', 'email']) {
      await table.locator(`.privacyHelp[data-row="${row}"]`).click();
      const dialog = page.locator('.modal.show');
      await expect(dialog.locator('.modal-title')).toHaveText(help[row].title);
      said.push((await dialog.locator('.modal-body').innerText()).trim());
      expect(said[said.length - 1].length, `${row} has no text`).toBeGreaterThan(20);
      await dialog.getByRole('button', { name: /^(OK|Close)$/ }).last().click();
      await expect(dialog).toHaveCount(0);
    }
    expect(new Set(said).size, 'two rows have the same help').toBe(3);
  });
});
