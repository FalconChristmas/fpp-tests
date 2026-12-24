import { test, expect } from './fixtures';

// SetPluginSetting() (fpp.js), which a plugin's settings page saves through:
// a setting that needs a restart or a reboot asks for one, before the
// plugin's callback, which may reload the page; one that was not saved says
// so and asks for neither.  The player is not written to.

const SAVED = '/api/plugin/fpp-tests-none/settings/';
type Page = import('@playwright/test').Page;

async function open(page: Page, status = 200) {
  const sent: string[] = [];
  await page.route((u) => u.pathname.startsWith(SAVED), (route) => status === 200
    ? route.fulfill({ json: { status: 'OK' } }) : route.fulfill({ status, body: 'no' }));
  await page.route(/\/api\/settings\/(restartFlag|rebootFlag)/, (route) => {
    if (route.request().method() !== 'PUT') return route.fallback();
    sent.push(`${new URL(route.request().url()).pathname.split('/').pop()}=${route.request().postData()}`);
    return route.fulfill({ json: { status: 'OK' } });
  });
  // A status poll that answers during the save puts the player's own flags on
  // the page, and an earlier spec may have left one up.
  await page.route((u) => u.pathname === '/api/system/status', async (route) => {
    const response = await route.fetch();
    return route.fulfill({ response, json: { ...await response.json(), restartFlag: 0, rebootFlag: 0 } });
  });
  await page.goto('/index.php');
  return sent;
}

// Saves, and returns what the callbacks saw of the page's flags.
const set = (page: Page, restart: number, reboot: number, isBool: boolean | null) => page.evaluate(([rs, rb, b]) =>
  new Promise<any>((resolve) => {
    const w = window as any;
    w.settings.restartFlag = 0;
    w.settings.rebootFlag = 0;
    const seen = (what: string) => () => resolve({ what, restart: Number(w.settings.restartFlag), reboot: Number(w.settings.rebootFlag) });
    w.SetPluginSetting('fpp-tests-none', 'Mode', '1', rs, rb, b, seen('saved'), seen('failed'));
  }), [restart, reboot, isBool] as const);

for (const [what, restart, reboot, flag] of [['a restart', 1, 0, 'restartFlag=1'], ['a quick restart', 2, 0, 'restartFlag=2'],
  ['a reboot', 0, 1, 'rebootFlag=1']] as const) {
  test(`a plugin setting that needs ${what} asks for it before the plugin hears it is saved`, async ({ page }) => {
    const sent = await open(page);
    expect(await set(page, restart, reboot, null)).toEqual({ what: 'saved', restart, reboot });
    await expect.poll(() => sent).toEqual([flag]);
  });
}

for (const [isBool, said] of [[null, 'Failed to save Mode setting.'], [true, 'Failed to Enable Mode.'],
  [false, 'Failed to Disable Mode.']] as const) {
  test(`a plugin setting that was not saved says "${said}" and asks for nothing`, async ({ page }) => {
    const sent = await open(page, 500);
    expect(await set(page, 1, 1, isBool)).toEqual({ what: 'failed', restart: 0, reboot: 0 });
    await expect(page.locator('.modal.show')).toContainText(said);
    expect(sent).toEqual([]);
  });
}
