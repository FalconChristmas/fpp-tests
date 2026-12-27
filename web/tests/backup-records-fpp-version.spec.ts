import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { keepingFile } from './privacy-helpers';
import { putFile } from './settings-file';

// A backup says which FPP wrote it.  Before fpp 91706a6fd ("feat(backup):
// record the FPP build and config version a backup came from") the only
// version in one was fpp_backup_version, the backup format number, "8.0"
// for every FPP from 8.0 through 10.5.  It now also carries fpp_version
// (the exact build, getFPPVersion()) and fpp_config_version (the upgrade
// level in /etc/fpp/config_version, when it is a number).

test.skip(!container, 'reads /etc/fpp/config_version inside the run-web.sh container');

test('a backup carries the FPP build and config version that wrote it', async ({ request }) => {
  const info = await (await request.get('/api/system/info')).json();
  const configVersion = inPlayer('sh', '-c', 'cat /etc/fpp/config_version 2>/dev/null || true').trim();

  const dl = await request.post('/backup.php', { form: { btnDownloadConfig: '1', backuparea: 'settings' } });
  expect(dl.ok()).toBe(true);
  const text = await dl.text();
  let backup: any;
  expect(() => { backup = JSON.parse(text); }, `no backup came back: ${text.slice(0, 300)}`).not.toThrow();
  // The control: the format number is still there, and unchanged in meaning.
  expect(backup.fpp_backup_version).toBeDefined();
  expect(backup.fpp_version, 'the backup does not say which FPP build wrote it').toBe(info.Version);
  if (/^\d+$/.test(configVersion)) {
    expect(backup.fpp_config_version, 'the backup does not carry the config version').toBe(Number(configVersion));
  } else {
    expect(backup.fpp_config_version, 'a config version was made up').toBeUndefined();
  }
});

test('the upgrade level is recorded as a number, and left out when the file holds something else', async ({ request }) => {
  // The player of this suite has no config_version of its own.
  const FILE = '/etc/fpp/config_version';
  const recorded = async () => {
    const r = await request.post('/backup.php', { form: { btnDownloadConfig: '1', backuparea: 'settings' } });
    return JSON.parse(await r.text()).fpp_config_version;
  };
  await keepingFile(FILE, async () => {
    putFile(FILE, '171\n');
    expect(await recorded()).toBe(171);
    putFile(FILE, 'fpp-tests\n');
    expect(await recorded()).toBeUndefined();
  });
});
