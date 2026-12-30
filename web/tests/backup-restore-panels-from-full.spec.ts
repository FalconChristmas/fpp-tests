import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { container, inPlayer } from './container';
import { MEDIA, exists, putFile, readFile, setSettingInFile, settingInFile, snapshotSettings } from './settings-file';

// Only the Channel Outputs restored, out of a backup made before the LED panel
// layout was kept with the panels.  A full backup has the layout in its system
// settings; without them it is worked out from the panels
// (backup-restore-led-panels.spec.ts has a grid of several rows and columns,
// and the backups that keep the layout with the panels).

test.skip(!container, 'seeds and checks files inside the run-web.sh container');

const OUT = `${MEDIA}/config/channeloutputs.json`;

// Restores the Channel Outputs of a backup with two panels side by side, and
// $settings as its system settings.
async function restore(request: APIRequestContext, settings?: Record<string, string>, panels = [{ row: 0, col: 0 }, { row: 0, col: 1 }]) {
  const before = exists(OUT) ? readFile(OUT) : null;
  const restoreSettings = snapshotSettings();
  try {
    putFile(OUT, JSON.stringify({ channelOutputs: [{ type: 'LEDPanelMatrix', subType: 'fpp-tests-panels', enabled: 0,
      panelWidth: 64, panelHeight: 32, panelScan: 16, panels }] }));
    const backup = await (await request.post('/backup.php', { form: { btnDownloadConfig: '1', backuparea: 'channelOutputs' } })).json();
    if (settings) backup.settings = { system_settings: [settings] };
    setSettingInFile('LEDPanelsLayout', '4x4');
    setSettingInFile('HostDescription', 'fpp-tests before');
    putFile(OUT, '{"channelOutputs":[]}');
    const r = await request.post('/backup.php', {
      multipart: { btnRestoreConfig: '1', restorearea: 'channelOutputs',
        conffile: { name: 'fpp-tests-full.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(backup)) } },
    });
    expect(r.ok()).toBe(true);
    return { restored: JSON.parse(readFile(OUT)).channelOutputs[0]?.subType, size: settingInFile('LEDPanelsSize'),
      layout: settingInFile('LEDPanelsLayout'), description: settingInFile('HostDescription') };
  } finally {
    if (before === null) inPlayer('rm', '-f', OUT); else putFile(OUT, before);
    restoreSettings();
    inPlayer('rm', '-f', '/fpp_restored');
  }
}
const FULL = { LEDPanelsLayout: '5x3', HostDescription: 'fpp-tests from the backup' };

test("restoring only the Channel Outputs of a full backup leaves this player's other settings", async ({ request }) => {
  expect(await restore(request, FULL)).toMatchObject({ restored: 'fpp-tests-panels', size: '64x32x16', description: 'fpp-tests before' });
});

test("restoring the Channel Outputs of a full backup takes the panel layout from the backup's settings", async ({ request }) => {
  // Regression: 288b2d9a7, with the two below.  It was worked out from the panels, and one row or
  // column gave none.
  expect((await restore(request, FULL)).layout).toBe('5x3');
});

test('a backup of one row of panels with no stored layout gets its layout from the panels', async ({ request }) => {
  expect((await restore(request)).layout).toBe('2x1');
});

test('so does one of a single column, of one panel, or of a full backup with no layout in its settings', async ({ request }) => {
  expect((await restore(request, undefined, [{ row: 0, col: 0 }, { row: 1, col: 0 }, { row: 2, col: 0 }])).layout).toBe('1x3');
  expect((await restore(request, undefined, [{ row: 0, col: 0 }])).layout).toBe('1x1');
  expect((await restore(request, { HostDescription: 'fpp-tests from the backup' })).layout).toBe('2x1');
});
