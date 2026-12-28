import { test, expect } from './fixtures';
import { container, inPlayer } from './container';

// A settings backup of Show Setup reads every entry of the playlists and
// scripts folders as a file.  Before fpp f7e901511 ("fix(backup): no "Is a
// directory" notice or empty entry for a subfolder") a subfolder there was
// read with file_get_contents(), which logged a PHP "Is a directory" notice
// on every backup and put the subfolder in the backup as an empty file (a
// restore then wrote back a file of that name).  Seen in a Pi 5 diagnostic
// report: four notices per backup.

test.skip(!container, 'seeds folders inside the run-web.sh container');

const MEDIA = '/home/fpp/media';
const DIR = 'fpp-tests-subfolder';
const SCRIPT = 'fpp-tests-subfolder-control.sh';

test('a subfolder of scripts or playlists is not backed up as a file', async ({ request }) => {
  inPlayer('sh', '-c', `mkdir -p ${MEDIA}/scripts/${DIR} ${MEDIA}/playlists/${DIR}`
    + ` && printf '#!/bin/sh\\necho fpp-tests\\n' > ${MEDIA}/scripts/${SCRIPT}`);
  try {
    const dl = await request.post('/backup.php', { form: { btnDownloadConfig: '1', backuparea: 'show_setup' } });
    expect(dl.ok()).toBe(true);
    const text = await dl.text();
    let backup: any;
    expect(() => { backup = JSON.parse(text); }, `no backup came back: ${text.slice(0, 300)}`).not.toThrow();
    const scripts = backup.show_setup.scripts;
    const playlists = backup.show_setup.playlist;
    // The control: the files beside the subfolders are there.
    expect(Object.keys(scripts), 'the backup does not carry the scripts').toContain(SCRIPT);
    expect(scripts, 'the scripts subfolder was backed up as a file').not.toHaveProperty(DIR);
    expect(playlists, 'the playlists subfolder was backed up as a file').not.toHaveProperty(DIR);
  } finally {
    inPlayer('sh', '-c', `rmdir ${MEDIA}/scripts/${DIR} ${MEDIA}/playlists/${DIR}; rm -f ${MEDIA}/scripts/${SCRIPT}`);
  }
});

test('the temporary file of a playlist that is being saved is not in the backup', async ({ request }) => {
  // Regression: e61d670223.  A playlist is saved to <name>.json.tmp.<pid>.<random>
  // first, which then takes the old one's place.  A backup made at that moment,
  // or after a power cut left the file there, had it as one more playlist.
  const NAME = 'fpp-tests-backup-temp.json';
  const TMP = `${NAME}.tmp.4711.0a1b2c3d`;
  inPlayer('sh', '-c', `cd ${MEDIA}/playlists && echo '{"name": "fpp-tests-backup-temp"}' > ${NAME} && echo '{"na' > ${TMP}`);
  try {
    const dl = await request.post('/backup.php', { form: { btnDownloadConfig: '1', backuparea: 'show_setup' } });
    const playlists = Object.keys(JSON.parse(await dl.text()).show_setup.playlist);
    expect(playlists, 'the control: the playlist itself').toContain(NAME);
    expect(playlists).not.toContain(TMP);
  } finally {
    inPlayer('sh', '-c', `rm -f ${MEDIA}/playlists/${NAME} ${MEDIA}/playlists/${TMP}`);
  }
});
