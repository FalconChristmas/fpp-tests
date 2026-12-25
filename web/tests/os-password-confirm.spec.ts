import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container, inPlayer } from './container';
import { requestsSeen } from './waits';
import { keepingFile, keepingSettings, setSettingInFile } from './privacy-helpers';

// The OS password's two boxes on Settings > System (CheckOSPassword() and
// CheckOSPasswordVerify() in fpp.js).  Leaving either box saves the password,
// which is the one SSH asks for, so it must be saved only when both say the
// same and it is long enough: a slip of the finger saved is a player its
// owner cannot log in to.
// The saves are answered by the test; one that got through would run chpasswd.

test.skip(!container, 'changes the settings file inside the run-web.sh container');

async function withOsPassword(page: Page, body: (saves: string[]) => Promise<void>) {
  // It is offered only on a real player, so the container's markers are changed.
  await keepingFile('/etc/fpp/container', () => keepingFile('/etc/fpp/platform', () => keepingSettings(async () => {
    inPlayer('rm', '-f', '/etc/fpp/container');
    inPlayer('sh', '-c', "mkdir -p /etc/fpp && printf '%s' 'BeagleBone Black' > /etc/fpp/platform");
    setSettingInFile('osPasswordEnable', '1');
    setSettingInFile('osPassword', '');
    setSettingInFile('osPasswordVerify', '');
    const saves: string[] = [];
    await page.route((u) => /\/api\/settings\/osPassword(Verify|Enable)?$/.test(u.pathname), (route) => {
      if (route.request().method() === 'GET') return route.fallback();
      saves.push(`${new URL(route.request().url()).pathname.split('/').pop()}=${route.request().postData()}`);
      return route.fulfill({ json: { status: 'OK' } });
    });
    await page.goto('/settings.php?tab=System');
    await page.click('#settings-system-tab');
    await expect(page.locator('#osPassword')).toBeVisible({ timeout: 15_000 });
    await body(saves);
  })));
}

test('two different passwords are not saved; the same one twice is, once', async ({ page }) => {
  test.setTimeout(120_000);
  await withOsPassword(page, async (saves) => {
    const password = page.locator('#osPassword');
    const verify = page.locator('#osPasswordVerify');
    await password.fill('fpp-tests-first');
    await password.press('Tab');
    await verify.fill('fpp-tests-frist');
    await verify.press('Tab');
    await expect(password, 'to be typed again').toHaveValue('');
    await requestsSeen(page);
    expect(saves).toEqual([]);

    await password.fill('fpp-tests-second');
    await password.press('Tab');
    await expect(verify).toHaveValue('');
    await verify.fill('fpp-tests-second');
    await verify.press('Tab');
    await expect.poll(() => saves).toEqual(['osPassword=fpp-tests-second']);
    await requestsSeen(page);
    expect(saves).toHaveLength(1);
  });
});

test('a password that is too short is refused with the reason, though typed the same twice', async ({ page }) => {
  test.setTimeout(120_000);
  await withOsPassword(page, async (saves) => {
    await page.locator('#osPassword').fill('short');
    await page.locator('#osPassword').press('Tab');
    await page.locator('#osPasswordVerify').fill('short');
    await page.locator('#osPasswordVerify').press('Tab');
    await expect(page.locator('#dialogOKPopup')).toContainText('Password Length should be 6 or more characters');
    await requestsSeen(page);
    expect(saves).toEqual([]);
  });
});
