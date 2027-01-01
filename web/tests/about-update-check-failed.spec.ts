import { test, expect } from './fixtures';

// The About page of a player without internet: it knows nothing about newer
// versions, and says that and not "up to date".  The two checks are answered
// here with what the player answers when it reaches nothing.  At the end, a
// release past its end of life, which needs an OS image either way.

const FAILED = {
  status: 'OK', branchUpgradeAvailable: false, branchUpgradeTarget: '', branchUpgradeVersion: '', isMajorVersionUpgrade: false,
  commitUpdateAvailable: false, remoteCommit: '', currentBranch: '', localCommit: '', versionUnknown: false, isEndOfLife: false,
  latestMajorVersion: 0, checked: false,
};

for (const [label, uiLevel] of [['basic', '0'], ['advanced', '1']] as const) {
  test(`without internet the About page does not say it is up to date, ${label} view`, async ({ page, baseURL }) => {
    // Regression: 9e120ec918 (#3467).  "Could not reach the update servers" stood
    // beside a green tick with "You're up to date!", and the operating system
    // was "current" though its list had not come either.
    const origin = new URL(baseURL!).origin;
    await page.route((url) => url.origin !== origin, (route) => route.abort());
    await page.addInitScript((level) => document.addEventListener('DOMContentLoaded', () => {
      (window as any).settings.uiLevel = level;
    }), uiLevel);
    await page.route('**/api/system/updateStatus*', (route) => route.fulfill({ json: FAILED }));
    await page.route('**/api/git/releases/os*', (route) => route.fulfill({ json: { status: 'Error', message: 'fpp-tests: no route' } }));
    await page.goto('/about.php');

    await expect(page.locator('#fppCardSubtitle')).toHaveText(/Could not reach the update servers/);
    await expect(page.getByText("You're up to date!").filter({ visible: true })).toHaveCount(0);
    // The version itself stays.
    await expect(page.locator(uiLevel === '0' ? '#fppVersionStandardCurrent' : '#fppVersionCurrent')
      .locator('.fpp-version-indicator__current')).toBeVisible();
    await expect(page.locator('#osCardSubtitle')).toHaveText(/Could not get the list of OS images/);
    await expect(page.locator('#osVersionStatusBadge')).toHaveText('Check Failed');
    await expect(page.locator('#osNoImages')).toBeHidden();
  });
}

// An end-of-life release, without and with an upgrade to the newest release on
// offer: what its OS card says for each answer of the list of OS images.
const END_OF_LIFE = { ...FAILED, isEndOfLife: true, latestMajorVersion: 99, checked: true };
const MAJOR_UPGRADE = { ...END_OF_LIFE, branchUpgradeAvailable: true, isMajorVersionUpgrade: true,
  branchUpgradeTarget: 'v99.0', branchUpgradeVersion: '99.0' };
const NO_ROUTE = { json: { status: 'Error', message: 'fpp-tests: no route' } };
const NOTHING = { json: { status: 'OK', files: [] } };
const NOT_LOADED = /An OS upgrade is required .* could not be loaded/;
for (const [label, update, answer, subtitle] of [
  ['whose list of OS images did not come', END_OF_LIFE, NO_ROUTE, NOT_LOADED],
  ['whose list of OS images ended in an error', END_OF_LIFE, { status: 500, body: '' }, NOT_LOADED],
  ['whose list of OS images has nothing for the board', END_OF_LIFE, NOTHING, /An OS upgrade is required .* no compatible image is listed/],
  ['with an upgrade on offer, whose list of OS images did not come', MAJOR_UPGRADE, NO_ROUTE, /install FPP 99\.0, .* could not be loaded/],
  ['with an upgrade on offer, whose list of OS images ended in an error', MAJOR_UPGRADE, { status: 500, body: '' }, /install FPP 99\.0, .* could not be loaded/],
] as const) {
  test(`an end-of-life release ${label} asks for an OS upgrade and says so`, async ({ page }) => {
    // Regression: 9e120ec918 (#3467).  "No compatible image is listed for this
    // board yet" was also said when the list had not come, and with an upgrade
    // on offer nothing said why there was no image to select.  The OS version
    // was "Up to Date" beside that.
    await page.route('**/api/system/updateStatus*', (route) => route.fulfill({ json: update }));
    await page.route('**/api/git/releases/os*', (route) => route.fulfill(answer));
    await page.goto('/about.php');
    await expect(page.locator('#eolBanner')).toBeVisible();
    await expect(page.locator('#osCardSubtitle')).toHaveText(subtitle);
    await expect(page.locator('#osVersionStatusBadge')).toHaveText('Upgrade Required');
    await expect(page.locator('#osNoImages')).toBeVisible({ visible: answer === NOTHING });
  });
}

test('an end-of-life release says that it is checking until the list of OS images comes', async ({ page }) => {
  // Regression: 9e120ec918 (#3467).  Until then it said that no compatible image
  // is listed: for seconds, on a player that waits for GitHub in vain.
  let answer: () => void = () => undefined;
  const held = new Promise<void>((resolve) => { answer = resolve; });
  await page.route('**/api/system/updateStatus*', (route) => route.fulfill({ json: END_OF_LIFE }));
  await page.route('**/api/git/releases/os*', async (route) => {
    await held;
    await route.fulfill(NOTHING);
  });
  await page.goto('/about.php');
  await expect(page.locator('#eolBanner')).toBeVisible();
  await expect(page.locator('#osCardSubtitle')).toHaveText(/An OS upgrade is required .* Checking for OS images/);
  answer();
  await expect(page.locator('#osCardSubtitle')).toHaveText(/no compatible image is listed/);
});
