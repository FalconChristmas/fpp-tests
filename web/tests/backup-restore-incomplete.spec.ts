import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { restoreOnPage } from './backup-page';
import { BACKUPS, exists, putFile, setSettingInFile, settingInFile, snapshotSettings } from './settings-file';

// A settings backup whose big parts are missing (config/backups/blobs holds
// them, the file only names them; backup-blob-store.spec.ts), restored or
// downloaded on a player that has finished setup.  Every way in refuses it
// whole: nothing of it is restored, and what is missing is said, since the
// way out (download it again from the player that made it) is not to be
// guessed from "not a valid backup".

test.skip(!container, 'seeds and checks files inside the run-web.sh container');

const NAME = 'fpp-tests-incomplete_20260101000000.json';
const HASH = 'e'.repeat(64);
const BACKUP = JSON.stringify({
  fpp_backup_version: '8.0', protected: false, backup_comment: 'fpp-tests incomplete',
  settings: { system_settings: [{ HostDescription: 'fpp-tests restored' }] },
  outputProcessors: { __fppBlob: { sha256: HASH, bytes: 10 } },
});
const MISSING = 'does not bring its blobs with it';

let restoreSettings: () => void;
test.beforeEach(() => {
  restoreSettings = snapshotSettings();
  setSettingInFile('HostDescription', 'fpp-tests before');
  inPlayer('rm', '-f', '/fpp_restored');
});
test.afterEach(() => {
  restoreSettings();
  inPlayer('rm', '-f', `${BACKUPS}/${NAME}`, '/fpp_restored');
});

function nothingRestored() {
  expect(settingInFile('HostDescription'), 'part of the backup was restored').toBe('fpp-tests before');
  expect(exists('/fpp_restored'), 'the next boot was told of a restore').toBe(false);
}

test('the Backup page refuses an uploaded backup with parts missing, says so, and restores none of it', async ({ page }) => {
  await restoreOnPage(page, NAME, BACKUP);
  await expect(page.locator('#rebootFlag li')).toContainText([`Restore: the uploaded backup ${NAME} is incomplete - `]);
  await expect(page.locator('#rebootFlag li')).toContainText([MISSING]);
  await expect(page.locator('#restoreSuccessFlag')).toHaveCount(0);
  nothingRestored();
});

test('a stored backup with parts missing is not restored', async ({ request }) => {
  putFile(`${BACKUPS}/${NAME}`, BACKUP);
  const r = await request.post(`/api/backups/configuration/restore/JsonBackups/${NAME}`, { data: 'settings' });
  expect((await r.json()).Success).toBe(false);
  nothingRestored();
});

test('restoring a stored backup with parts missing says what is missing', async ({ request }) => {
  test.fail(true, 'RestoreJsonBackup writes "data could not be decoded properly" over the reason (FUTURE.md)');
  putFile(`${BACKUPS}/${NAME}`, BACKUP);
  const r = await request.post(`/api/backups/configuration/restore/JsonBackups/${NAME}`, { data: 'settings' });
  expect(JSON.stringify((await r.json()).Message)).toContain(MISSING);
});

test('a stored backup with parts missing is not handed out as a download', async ({ request }) => {
  putFile(`${BACKUPS}/${NAME}`, BACKUP);
  const r = await request.get(`/api/backups/configuration/JsonBackups/${NAME}`);
  const body = await r.text();
  expect(JSON.parse(body).Status, body).toMatch(/^Unable to rebuild backup: /);
  expect(body).toContain(MISSING);
  expect(body, 'the backup itself was sent').not.toContain('fpp-tests incomplete');
});
