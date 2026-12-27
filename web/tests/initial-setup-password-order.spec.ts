import { test, expect } from './fixtures';
import { container } from './container';
import { setSettingInFile, snapshotSettings } from './settings-file';

// The setup wizard's UI password and its verification, whichever of the two
// is typed last: they are taken only once they agree and are long enough.

test.skip(!container, 'needs the player run-web.sh serves (FPP_TESTS_WEB_CONTAINER)');

let restoreSettings: () => void;
test.beforeEach(() => { restoreSettings = snapshotSettings(); });
test.afterEach(() => restoreSettings());

test('a password typed after its verification is taken when the two agree', async ({ page }) => {
  setSettingInFile('initialSetup-02', '0');
  setSettingInFile('passwordEnable', '0');
  await page.goto('/initialSetup.php');
  await expect(page.locator('.setupStep[data-step="1"]')).toBeVisible();
  // The fields as their step has them; nothing is saved before Finish.
  await page.evaluate(() => {
    const w = window as any;
    w.fppTestsTaken = [];
    w.passwordChanged = () => { w.fppTestsTaken.push(['password', w.$('#password').val()]); };
    w.passwordVerifyChanged = () => { w.fppTestsTaken.push(['verify', w.$('#passwordVerify').val()]); };
  });
  const type = (id: string, value: string) => page.evaluate(([id, value]) => { (window as any).$(id).val(value).trigger('change'); }, [id, value]);
  const taken = () => page.evaluate(() => (window as any).fppTestsTaken.splice(0));
  const password = page.locator('#password'), verify = page.locator('#passwordVerify');

  await type('#passwordVerify', 'fpp-tests-pw');
  await expect(password).toHaveValue('');
  expect(await taken()).toEqual([]);
  await type('#password', 'fpp-tests-pw');
  expect(await taken()).toEqual([['verify', 'fpp-tests-pw'], ['password', 'fpp-tests-pw']]);

  // Changed on its own, the old verification no longer counts.
  await type('#password', 'fpp-tests-other');
  await expect(verify).toHaveValue('');
  expect(await taken()).toEqual([]);

  // Agreeing, but too short.
  await type('#passwordVerify', 'short');
  await type('#password', 'short');
  await expect(page.locator('#dialogOKPopup')).toContainText('Password Length should be 6 or more characters');
  expect(await taken()).toEqual([]);
});
