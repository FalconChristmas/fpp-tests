import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { container, inPlayer } from './container';
import { MEDIA, deviceUUID, settingInFile, snapshotSettings } from './settings-file';

// The Backup page's Restore Configuration form has two boxes, both ticked by
// default: "Keep Existing Network Settings" (keepExitingNetwork) and "Keep
// Existing Player/Remote Settings" (keepMasterSlave).  Ticked, a restore
// leaves this player's interface configs and its fppMode alone; unticked, it
// takes the backup's.  A Remote restored as a Player runs its own schedule,
// and an interface config from another player can take this one off the
// network, so the default matters.  No other spec sends either box: they
// all restore as if both were unticked.  (The API and setup wizard restores
// always keep the network: backup-restore-network.spec.ts.)

const CONFIG = `${MEDIA}/config`;
const IFACE = `${CONFIG}/interface.fpptest0`;

test.skip(!container, 'needs the player run-web.sh serves (FPP_TESTS_WEB_CONTAINER)');

async function restore(request: APIRequestContext, area: string, backup: object, keep: { network?: boolean; mode?: boolean }) {
  const multipart: Record<string, any> = {
    btnRestoreConfig: '1',
    restorearea: area,
    conffile: { name: 'fpp-tests.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(backup)) },
  };
  // A ticked checkbox is posted as "on"; an unticked one is not posted at all.
  if (keep.network) multipart.keepExitingNetwork = 'on';
  if (keep.mode) multipart.keepMasterSlave = 'on';
  const r = await request.post('/backup.php', { multipart });
  expect(r.ok(), await r.text()).toBe(true);
}

// A settings backup from this player (its own identity, so nothing is held
// back as another device's), saying it is a Remote.
function remoteBackup(marker: string) {
  return {
    fpp_backup_version: '8.0', protected: false, backup_comment: 'fpp-tests keep boxes',
    settings: {
      system_settings: [{
        privacyConsent: JSON.stringify({ settings: {}, version: 1, uuid: deviceUUID() }),
        HostDescription: marker,
        fppMode: 'remote',
      }],
    },
  };
}

for (const ticked of [true, false]) {
  test(`a settings restore with "Keep Existing Player/Remote Settings" ${ticked ? 'ticked keeps this player\'s mode' : 'unticked takes the backup\'s mode'}`, async ({ request }) => {
    const restoreSettings = snapshotSettings();
    const mode = settingInFile('fppMode') ?? 'player';
    expect(mode, 'the player is already a Remote: the backup says nothing new').not.toBe('remote');
    const marker = `fpp-tests-keep-mode-${ticked ? 'on' : 'off'}`;
    try {
      await restore(request, 'settings/system_settings', remoteBackup(marker), { network: true, mode: ticked });
      // The control: the rest of the backup's settings were restored.
      expect(settingInFile('HostDescription')).toBe(marker);
      expect(settingInFile('fppMode') ?? 'player').toBe(ticked ? mode : 'remote');
    } finally {
      restoreSettings();
      inPlayer('rm', '-f', '/fpp_restored');
    }
  });

  test(`a network restore with "Keep Existing Network Settings" ${ticked ? 'ticked writes no interface config' : 'unticked writes the backup\'s'}`, async ({ request }) => {
    const restoreSettings = snapshotSettings();
    const backup = {
      fpp_backup_version: '8.0',
      network: { 'interface.fpptest0': [['INTERFACE=fpptest0', 'PROTO=static', 'ADDRESS=192.0.2.50']] },
    };
    try {
      await restore(request, 'network', backup, { network: ticked, mode: true });
      const written = inPlayer('sh', '-c', `cat ${IFACE} 2>/dev/null || true`);
      if (ticked) expect(written, 'the restore wrote an interface config').toBe('');
      else expect(written).toContain('ADDRESS=192.0.2.50');
    } finally {
      inPlayer('rm', '-f', IFACE, '/fpp_restored');
      restoreSettings(); // the network restore asks for a reboot
    }
  });
}
