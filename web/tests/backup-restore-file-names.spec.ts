import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { container, inPlayer } from './container';
import { BACKUPS, MEDIA, exists, putFile, readFile, snapshotSettings } from './settings-file';

// A backup holds its playlists and scripts by file name, and a backup is a
// file anyone can hand you.  A name with a path in it would be written
// outside the area's own folder, by a request the web server's sudo rights
// stand behind, so it is skipped and the rest of the area is restored
// (www/backup.php IsSafeRestoreFilename()).  The Miscellaneous area has a
// check of its own (backup-restore-misc-configs.spec.ts).

test.skip(!container, 'seeds and checks files inside the run-web.sh container');

const BACKUP = 'fpp-tests-file-names.json';
const clean = () => inPlayer('sh', '-c',
  `rm -rf ${MEDIA}/fpp-tests-out* ${MEDIA}/config/fpp-tests-out* ${MEDIA}/playlists/fpp-tests-* ${MEDIA}/playlists/20261224 ` +
  `${MEDIA}/scripts/fpp-tests-* /tmp/fpp-tests-out* ${BACKUPS}/${BACKUP}`);

let restoreSettings: () => void;
let markerBefore = false;
test.beforeEach(() => {
  restoreSettings = snapshotSettings();   // a restore raises the restart flag
  markerBefore = exists('/fpp_restored');
  inPlayer('mkdir', '-p', BACKUPS);
  clean();
});
test.afterEach(() => {
  clean();
  if (!markerBefore) inPlayer('rm', '-f', '/fpp_restored');
  restoreSettings();
});

async function restore(request: APIRequestContext, sub: string, files: Record<string, string[]>) {
  putFile(`${BACKUPS}/${BACKUP}`, JSON.stringify({ fpp_backup_version: '7', show_setup: { [sub]: files } }));
  const r = await request.post(`/api/backups/configuration/restore/JsonBackups/${BACKUP}`, { data: 'show_setup' });
  expect(r.status(), await r.text()).toBe(200);
  return r.json();
}

for (const [sub, folder, ext] of [['playlist', 'playlists', 'json'], ['scripts', 'scripts', 'sh']] as const) {
  test(`${folder} whose names in a backup lead out of their folder are not written, and the others are`, async ({ request }) => {
    const answer = await restore(request, sub, {
      [`../fpp-tests-out.${ext}`]: ['outside'],
      [`../config/fpp-tests-out.${ext}`]: ['outside'],
      [`../../../../../../../tmp/fpp-tests-out.${ext}`]: ['outside'],
      [`/tmp/fpp-tests-out-abs.${ext}`]: ['outside'],
      '..': ['outside'],
      '.': ['outside'],
      '': ['outside'],
      // A name of digits only is a number by the time PHP has it.
      ...(sub === 'playlist' ? { 20261224: ['number'] } : {}),
      [`fpp-tests-in side.${ext}`]: ['{"first":', '"second"}'],
    });
    expect(inPlayer('sh', '-c', `find ${MEDIA}/ /tmp -name 'fpp-tests-out*' 2>/dev/null || true`).trim(),
      'a file was written outside its folder').toBe('');
    // The rest of the area came back, line for line.
    expect(readFile(`${MEDIA}/${folder}/fpp-tests-in side.${ext}`)).toBe('{"first":\n"second"}');
    if (sub === 'playlist') expect(readFile(`${MEDIA}/playlists/20261224`)).toBe('number');
    expect(answer.Success, JSON.stringify(answer)).toBe(true);
    expect(answer.Message.show_setup[sub], JSON.stringify(answer)).toMatchObject({ SUCCESS: true });
  });
}
