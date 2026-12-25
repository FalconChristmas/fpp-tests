import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { BACKUPS, MEDIA, exists, putFile, settingInFile, snapshotSettings } from './settings-file';

// The Virtual EEPROM backup area: cape-eeprom.bin is binary, so the backup
// carries it base64 (not split into lines, not run through the sensitive-data
// filter) and a restore writes the bytes back.

test.skip(!container, 'seeds and checks files inside the run-web.sh container');

const EEPROM = `${MEDIA}/config/cape-eeprom.bin`;

test('the Virtual EEPROM area backs up and restores the cape EEPROM bytes', async ({ request }) => {
  // Regression: fa23e08f1.  cape-eeprom.bin was not a backup area at all, so
  // a backup and restore left a player without its virtual cape.  Bytes that
  // are not text (NUL, 0xff, a CR/LF pair) must survive the round trip.
  const had = exists(EEPROM);
  const kept = had ? inPlayer('base64', EEPROM) : '';
  const restoreSettings = snapshotSettings();
  const original = Buffer.from([0x46, 0x50, 0x30, 0x32, 0x00, 0xff, 0xfe, 0x0d, 0x0a, 0x80, 0x00, 0x41]);
  try {
    putFile(EEPROM, original);
    const dl = await request.post('/backup.php', { form: { btnDownloadConfig: '1', backuparea: 'virtualEEPROM' } });
    expect(dl.ok()).toBe(true);
    const backup = await dl.body();
    expect(JSON.parse(backup.toString()).virtualEEPROM?.['cape-eeprom.bin']?.[0], 'the backup does not carry the EEPROM')
      .toBe(original.toString('base64'));

    putFile(EEPROM, Buffer.from('changed'));
    const r = await request.post('/backup.php', {
      multipart: {
        btnRestoreConfig: '1',
        restorearea: 'virtualEEPROM',
        conffile: { name: 'fpp-tests-eeprom.json', mimeType: 'application/json', buffer: backup },
      },
    });
    expect(r.ok()).toBe(true);
    const restored = Buffer.from(inPlayer('base64', EEPROM).replace(/\s/g, ''), 'base64');
    expect(restored.toString('hex')).toBe(original.toString('hex'));
  } finally {
    if (had) putFile(EEPROM, Buffer.from(kept.replace(/\s/g, ''), 'base64')); else inPlayer('rm', '-f', EEPROM);
    restoreSettings();
    inPlayer('rm', '-f', '/fpp_restored');
  }
});

// Run body with the player's cape-eeprom.bin (or its absence) and settings put
// back afterwards.
async function keepingEeprom(body: () => Promise<void>) {
  const had = exists(EEPROM);
  const kept = had ? inPlayer('base64', EEPROM) : '';
  const restoreSettings = snapshotSettings();
  try {
    await body();
  } finally {
    if (had) putFile(EEPROM, Buffer.from(kept.replace(/\s/g, ''), 'base64')); else inPlayer('rm', '-f', EEPROM);
    restoreSettings();
    inPlayer('rm', '-f', `${BACKUPS}/${BLANK}`, '/fpp_restored');
  }
}

const BLANK = 'fpp-tests-blank-eeprom_20260101000000.json';

test("a restore of All from a player with no virtual EEPROM keeps this player's", async ({ request }) => {
  // Regression: f72599b9d (fpp#3294).  A player with no cape-eeprom.bin backed
  // the area up as [""], and a restore of All wrote that over this player's
  // EEPROM: a 0-byte file, reported as restored, and no cape after the reboot.
  await keepingEeprom(async () => {
    const original = Buffer.from([0x46, 0x50, 0x50, 0x30, 0x32, 0x00, 0xff, 0x0d, 0x0a]);
    putFile(EEPROM, original);
    putFile(`${BACKUPS}/${BLANK}`, JSON.stringify({
      fpp_backup_version: '8.0', protected: false, backup_comment: 'fpp-tests blank EEPROM',
      settings: { system_settings: [{ HostDescription: 'fpp-tests-blank-eeprom' }] },
      virtualEEPROM: { 'cape-eeprom.bin': [''] },
    }));
    const r = await request.post(`/api/backups/configuration/restore/JsonBackups/${BLANK}`, { data: 'all' });
    const body = await r.text();
    // The control: the restore ran.
    expect(settingInFile('HostDescription'), body).toBe('fpp-tests-blank-eeprom');
    expect(inPlayer('base64', EEPROM).replace(/\s/g, ''), 'the EEPROM was overwritten').toBe(original.toString('base64'));
    expect(JSON.parse(body).Message, 'the EEPROM is reported as restored').not.toHaveProperty('virtualEEPROM');
  });
});

test('a player with no virtual EEPROM leaves it out of its backup', async ({ request }) => {
  // Regression: eff22e2b3.  The backup used to carry a blank entry for the missing file, which an FPP
  // without f72599b9d restores as an empty EEPROM.
  await keepingEeprom(async () => {
    const backup = async () => {
      const dl = await request.post('/backup.php', { form: { btnDownloadConfig: '1', backuparea: 'all' } });
      expect(dl.ok()).toBe(true);
      return JSON.parse(await dl.text());
    };
    putFile(EEPROM, 'fpp-tests');
    expect((await backup()).virtualEEPROM, 'the control: a real EEPROM is backed up')
      .toEqual({ 'cape-eeprom.bin': [Buffer.from('fpp-tests').toString('base64')] });
    inPlayer('rm', '-f', EEPROM);
    const without = await backup();
    expect(without).toHaveProperty('settings');
    expect(without).not.toHaveProperty('virtualEEPROM');
  });
});

for (const [what, area] of [['a blank entry for', { 'cape-eeprom.bin': [''] }], ['no entry for', undefined]] as const) {
  test(`a restore of one area says so when the backup has ${what} it`, async ({ request, page }) => {
    // Regression: 3b3f81bb4.  The page said "Backup Restored" over an empty list (or nothing at all),
    // and the API failed with an empty Message.
    const NOTHING = 'Nothing was restored: the backup has nothing usable for the selected area.';
    await keepingEeprom(async () => {
      const content = JSON.stringify({
        fpp_backup_version: '8.0', protected: false, backup_comment: 'fpp-tests blank EEPROM', virtualEEPROM: area,
      });
      putFile(`${BACKUPS}/${BLANK}`, content);
      const r = await request.post(`/api/backups/configuration/restore/JsonBackups/${BLANK}`, { data: 'virtualEEPROM' });
      const reply = await r.json();
      expect(reply.Success).toBe(false);
      expect(reply.Message).toBe(NOTHING);

      const posted = await request.post('/backup.php', {
        multipart: {
          btnRestoreConfig: '1', restorearea: 'virtualEEPROM',
          conffile: { name: 'fpp-tests-eeprom.json', mimeType: 'application/json', buffer: Buffer.from(content) },
        },
      });
      await page.setContent((await posted.text()).replace(/<script[\s\S]*?<\/script>/g, ''));
      await expect(page.locator('#restoreNothingFlag')).toHaveText(NOTHING);
      await expect(page.locator('#restoreSuccessFlag')).toHaveCount(0);
    });
  });
}

test("a restore of All that only had network settings says this player's were kept", async ({ request }) => {
  // Also 3b3f81bb4: the backup did have something, and this player kept its own.
  await keepingEeprom(async () => {
    putFile(`${BACKUPS}/${BLANK}`, JSON.stringify({
      fpp_backup_version: '8.0', protected: false, backup_comment: 'fpp-tests network only',
      network: { dns: [{ DNS1: '192.0.2.1' }] },
    }));
    const r = await request.post(`/api/backups/configuration/restore/JsonBackups/${BLANK}`, { data: 'all' });
    expect((await r.json()).Message).toBe("Nothing was restored: this player's network settings were kept.");
  });
});
