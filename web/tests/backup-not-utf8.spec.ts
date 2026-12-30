import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { php } from './privacy-helpers';
import { BACKUPS, MEDIA, putFile, readFile } from './settings-file';

// A settings backup with something in it JSON can't hold.
//
// Regression: 1e7d784345. json_encode() returned false for the whole backup, which
// was written as a 0-byte file and reported as made: one accented letter in a
// script saved by a Windows editor left every backup empty, the automatic ones
// too. A JSON config file with such a letter was left out of the backup.

test.skip(!container, 'puts files into the run-web.sh container');

const SCRIPT = `${MEDIA}/scripts/fpp-tests-accent.sh`;
const CONFIG = `${MEDIA}/config/fpp-tests-accent.json`;
// Only empty ones: an automatic backup may be written at the same time.
const empty = () => inPlayer('sh', '-c', `find ${BACKUPS} -maxdepth 1 -size 0 -printf '%f\\n' 2>/dev/null || true`).split('\n').filter((n) => n.endsWith('.json'));
const make = async (request: any) =>
  (await request.post('/api/backups/configuration', { data: 'fpp-tests not UTF-8', timeout: 60_000 })).json();

test.afterEach(() => { inPlayer('rm', '-f', SCRIPT, CONFIG); });

for (const [encoding, letter] of [['utf8', '\u00e8'], ['latin1', '\ufffd']] as const) {
  test(`a backup is complete with ${encoding} letters in a script and a config file`, async ({ request }) => {
    putFile(SCRIPT, Buffer.from('#!/bin/bash\n# Lumi\u00e8res\necho on\n', encoding));
    putFile(CONFIG, Buffer.from('{"name": "Lumi\u00e8res", "port": 7}', encoding));
    const body = await make(request);
    expect(body.success, JSON.stringify(body)).toBe(true);
    try {
      const text = readFile(body.backup_file_path);
      expect(text.length, `${body.backup_file_path} was reported as made`).toBeGreaterThan(0);
      const backup = JSON.parse(text);
      expect(backup.show_setup.scripts['fpp-tests-accent.sh']).toEqual(['#!/bin/bash', `# Lumi${letter}res`, 'echo on', '']);
      expect(backup.misc_configs.configs[0]['fpp-tests-accent.json']).toEqual({ name: `Lumi${letter}res`, port: 7 });
    } finally {
      inPlayer('rm', '-f', body.backup_file_path);
    }
  });
}

test('a backup that can\'t be encoded is reported as failed and leaves no empty file', async ({ request }) => {
  // As deep as json_decode() takes, so too deep inside the backup.
  putFile(CONFIG, '['.repeat(510) + ']'.repeat(510));
  const before = empty();
  const body = await make(request);
  const added = empty().filter((n) => !before.includes(n));
  for (const n of added) inPlayer('rm', '-f', `${BACKUPS}/${n}`);
  expect(body.success, JSON.stringify(body)).toBe(false);
  expect(added).toEqual([]);
});

// Regression: 292b44f3f.  The request for an automatic backup was JSON that
// could not be encoded, so an empty one was sent: the backup was made without
// its comment and what set it off.
test("an automatic backup set off by a file with such a letter in its name keeps its comment", () => {
  const list = () => inPlayer('ls', BACKUPS).split('\n').filter((f) => f.endsWith('.json'));
  const before = list();
  const comment = 'Config File Lumi\\xe8res.json was uploaded/modified.';
  expect(php(`echo var_export(GenerateBackupViaAPI("${comment}", "config_file/Lumi\\xe8res.json"), true);`)).toBe('true');
  const made = list().filter((f) => !before.includes(f));
  try {
    const backups = made.map((f) => JSON.parse(readFile(`${BACKUPS}/${f}`)));
    expect(backups.map((b) => [b.backup_comment, b.backup_trigger_source])).toContainEqual(
      ['Config File Lumi\ufffdres.json was uploaded/modified.', 'config_file/Lumi\ufffdres.json']);
  } finally {
    for (const f of made) inPlayer('rm', '-f', `${BACKUPS}/${f}`);
  }
});
