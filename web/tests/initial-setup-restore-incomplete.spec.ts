import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { MEDIA, setSettingInFile, settingInFile, snapshotSettings } from './settings-file';

// A settings backup copied off a player by hand leaves its big parts behind:
// the file only names them (config/backups' blob store).  The setup wizard on
// a new player refuses such a file and says what to do, and restores nothing
// of it: a half restored player would have finished setup without them.

test.skip(!container, 'needs the player run-web.sh serves (FPP_TESTS_WEB_CONTAINER)');

const NAME = 'fpp-tests-incomplete.json';
const HASH = 'f'.repeat(64);

let restoreSettings: () => void;
test.beforeEach(() => { restoreSettings = snapshotSettings(); });
test.afterEach(() => {
  restoreSettings();
  inPlayer('rm', '-f', `${MEDIA}/config/backups/${NAME}`, '/fpp_restored');
});

test('the setup wizard refuses a backup whose parts were left behind, and restores none of it', async ({ page }) => {
  setSettingInFile('initialSetup-02', '0');
  setSettingInFile('HostDescription', 'fpp-tests before');
  setSettingInFile('rebootFlag', '0');
  await page.goto('/initialSetup.php');
  await page.click('input[value="Restore from Backup"]');
  await expect(page.locator('#restoreDialog')).toBeVisible();
  const backup = { fpp_backup_version: '8.0', settings: {
    system_settings: [{ HostDescription: 'fpp-tests restored' }],
    channelOutputs: { __fppBlob: { sha256: HASH, bytes: 10 } },
  } };
  await page.setInputFiles('#restoreFileInput', { name: NAME, mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(backup)) });
  await page.click('#uploadRestoreBtn');
  const status = page.locator('#restoreStatus');
  await expect(status).toContainText('Incomplete backup file', { timeout: 30_000 });
  await expect(status).toContainText('download it through the FPP web UI instead');
  await expect(page).toHaveURL(/initialSetup\.php/);
  expect(settingInFile('HostDescription'), 'part of the backup was restored').toBe('fpp-tests before');
  expect(settingInFile('initialSetup-02'), 'setup was finished').toBe('0');
  expect(settingInFile('rebootFlag')).toBe('0');
});
