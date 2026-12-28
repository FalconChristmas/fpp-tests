import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { MEDIA, putFile, snapshotSettings } from './settings-file';

// A backup can't hold a script that isn't UTF-8 exactly: it has U+FFFD for each
// such letter.  A restore leaves the script alone while it is still the one that
// was backed up, and writes what the backup has otherwise.
//
// Regression: c438346c0.  The restore wrote the U+FFFD version over the good script.

test.skip(!container, 'puts files into the run-web.sh container');

const SCRIPT = `${MEDIA}/scripts/fpp-tests-not-utf8.sh`;
const hex = () => inPlayer('sh', '-c', `od -An -v -tx1 ${SCRIPT} | tr -d ' \\n'`).trim();

let putBack: () => void;
test.beforeEach(() => { putBack = snapshotSettings(); });
test.afterEach(() => { inPlayer('rm', '-f', SCRIPT); putBack(); });

const LATIN1 = Buffer.from('#!/bin/bash\n# Lumi\u00e8res\necho on\n', 'latin1');
const BINARY = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 1, 0xff, 0xfe, 0x0a, 0xe2, 0x82, 0x0a, 0xc3, 0x28, 0]);
const REPLACED = Buffer.from('#!/bin/bash\n# Lumi\ufffdres\necho on\n', 'utf8');
const UTF8 = Buffer.from('#!/bin/bash\n# Lumi\u00e8res\necho on\n', 'utf8');
const OTHER = Buffer.from('#!/bin/bash\n# Lumi\u00e8res\necho off\n', 'latin1');

for (const [what, saved, onPlayer, after] of [
  ['an unchanged latin1 script is left as it is', LATIN1, LATIN1, LATIN1],
  ['an unchanged file that is not text is left as it is', BINARY, BINARY, BINARY],
  ['a latin1 script that was changed since is restored', LATIN1, OTHER, REPLACED],
  ['a latin1 script that was deleted since is restored', LATIN1, null, REPLACED],
  ['a UTF-8 script is restored', UTF8, OTHER, UTF8],
] as const) {
  test(what, async ({ request }) => {
    putFile(SCRIPT, saved);
    const dl = await request.post('/backup.php', { form: { btnDownloadConfig: '1', backuparea: 'show_setup' } });
    expect(dl.ok()).toBe(true);
    const buffer = await dl.body();
    expect(buffer.toString(), 'the backup has the script').toContain('fpp-tests-not-utf8.sh');
    if (onPlayer) putFile(SCRIPT, onPlayer);
    else inPlayer('rm', '-f', SCRIPT);

    const r = await request.post('/backup.php', {
      multipart: {
        btnRestoreConfig: '1', restorearea: 'show_setup',
        conffile: { name: 'fpp-tests-not-utf8.json', mimeType: 'application/json', buffer },
      },
    });
    expect(r.ok()).toBe(true);
    expect(hex()).toBe(after.toString('hex'));
  });
}
