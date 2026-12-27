import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { BACKUPS, MEDIA, exists, putFile, readFile, snapshotSettings } from './settings-file';

// The Backup page with a backup from an old FPP, which kept them beside the
// config files, with an uploaded backup of a WiFi player, and a File Copy of
// the Virtual EEPROM.

test.skip(!container, 'needs the player run-web.sh serves (FPP_TESTS_WEB_CONTAINER)');

test('settings backups an old FPP left in config/ are moved to the backups folder and listed', async ({ page, request }) => {
  const old = 'fpp-tests_all-backup_v3_20201201120000.json';
  const other = 'fpp-tests-backup-notes.json';
  const text = JSON.stringify({ fpp_backup_version: '3', backup_comment: 'fpp-tests old one' });
  try {
    putFile(`${MEDIA}/config/${old}`, text);
    putFile(`${MEDIA}/config/${other}`, '{}');
    await page.goto('/backup.php');
    expect(readFile(`${BACKUPS}/${old}`)).toBe(text);
    expect(exists(`${MEDIA}/config/${old}`)).toBe(false);
    // Not one: it stays with the config.
    expect(exists(`${MEDIA}/config/${other}`)).toBe(true);
    const list = await (await request.get('/api/backups/configuration/list')).json();
    expect(list.map((b: any) => b.backup_filename)).toContain(old);
    await expect(page.locator('#tab-jsonBackup')).toContainText('fpp-tests old one', { timeout: 15_000 });
  } finally {
    inPlayer('rm', '-f', `${MEDIA}/config/${old}`, `${MEDIA}/config/${other}`, `${BACKUPS}/${old}`);
  }
});

test('choosing a backup file offers Restore, and a restored WiFi network is shown with its name', async ({ page }) => {
  const backup = {
    fpp_backup_version: '8.0',
    network: { 'interface.fpptest1': [['INTERFACE=fpptest1', 'PROTO=static', 'ADDRESS=192.0.2.44', 'NETMASK=255.255.255.0', 'GATEWAY=192.0.2.1', 'SSID=fpp-tests-net', 'PSK=fpp-tests-psk']] },
  };
  const restoreSettings = snapshotSettings();
  try {
    await page.goto('/backup.php');
    const button = page.locator('#btnRestoreConfig');
    await expect(button).toBeHidden();
    await page.locator('#btnUploadConfig').setInputFiles({ name: 'fpp-tests.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(backup)) });
    await expect(button).toBeVisible();
    await page.locator('#restorearea').selectOption('network');
    await page.evaluate(() => document.querySelectorAll<HTMLInputElement>('input[name=keepExitingNetwork]').forEach((b) => { b.checked = false; }));
    page.on('dialog', (d) => d.accept());
    await button.click();
    const shown = page.locator('#restoreSuccessFlag');
    await expect(shown).toContainText('SSID: fpp-tests-net');
    await expect(shown).toContainText('IP: 192.0.2.44');
    await expect(shown).not.toContainText('fpp-tests-psk');
    expect(readFile(`${MEDIA}/config/interface.fpptest1`)).toContain('SSID=fpp-tests-net\n');
  } finally {
    restoreSettings();
    inPlayer('rm', '-f', `${MEDIA}/config/interface.fpptest1`, '/fpp_restored');
  }
});

test('a File Copy with Virtual EEPROM ticked asks for the EEPROM', async ({ page }) => {
  let flags: string | null = null;
  await page.route((u) => u.pathname.includes('/api/settings/'),
    (route) => route.request().method() === 'GET' ? route.continue() : route.fulfill({ json: { status: 'OK' } }));
  await page.route(/\/copystorage\.php\?/, (route) => {
    flags = new URL(route.request().url()).searchParams.get('flags');
    return route.fulfill({ contentType: 'text/plain', body: 'stub\nDONE\n' });
  });
  page.on('dialog', (d) => d.accept());
  await page.goto('/backup.php');
  await page.click('#backups-fileCopy-tab');
  await page.evaluate(() => {
    for (const box of document.querySelectorAll<HTMLInputElement>('#tab-fileCopy input[type=checkbox][id^="backup."]')) {
      box.checked = ['backup.EEPROM', 'backup.Playlists'].includes(box.id);
    }
  });
  await page.click('#tab-fileCopy input[type=button][value="Copy"]');
  await expect.poll(() => flags).not.toBeNull();
  expect(flags!.trim().split(' ')).toEqual(['Playlists', 'EEPROM']);
});
