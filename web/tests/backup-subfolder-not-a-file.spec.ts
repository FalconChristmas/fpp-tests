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
