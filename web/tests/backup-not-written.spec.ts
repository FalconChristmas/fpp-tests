import { test, expect } from './fixtures';
import { container, inPlayer } from './container';

// A JSON settings backup that could not be written -- a full or read-only
// card -- has to be a failure to whoever asked for it: one reported as made
// is found missing on the day it is needed.

test.skip(!container, "takes away the player's backup directory inside the run-web.sh container");

const DIR = '/home/fpp/media/config/backups';
const ASIDE = `${DIR}.fpp-tests`;
const make = async (request: any) => {
  const r = await request.post('/api/backups/configuration', { data: 'fpp-tests not written', timeout: 60_000 });
  return { status: r.status(), body: await r.json() };
};

test('a settings backup that could not be written is reported as failed', async ({ request }) => {
  const names = () => inPlayer('sh', '-c', `ls ${DIR} 2>/dev/null || true`).split('\n').filter(Boolean);
  inPlayer('mkdir', '-p', DIR);
  const before = names();
  // Nothing can be created under /proc, whoever PHP runs as.
  inPlayer('sh', '-c', `mv ${DIR} ${ASIDE} && ln -s /proc/self ${DIR}`);
  let failed, page;
  try {
    failed = await make(request);
    page = await (await request.post('/backup.php', { form: { btnDownloadConfig: '1', backuparea: 'settings' } })).text();
  } finally {
    inPlayer('sh', '-c', `rm ${DIR} && mv ${ASIDE} ${DIR}`);
    // PHP remembers for two minutes where the link led, and the specs after
    // this one could make no backup: start it afresh.
    inPlayer('sh', '-c',
      'm=$(cat /run/php/php8.4-fpm.pid 2>/dev/null); [ -n "$m" ] && kill -QUIT "$m"; ' +
      'for i in $(seq 50); do pgrep -x php-fpm8.4 > /dev/null || break; sleep 0.1; done; php-fpm8.4 -R && ' +
      'for i in $(seq 50); do [ -S /run/php/php8.4-fpm.sock ] && break; sleep 0.1; done');
  }
  expect(failed.body.success, JSON.stringify(failed)).toBe(false);
  expect(names()).toEqual(before);
  // Download on the page: no file, and the page says so.
  expect(page).toMatch(/Backup failed: <br>\s*<ul>/);
  expect(page).toMatch(/<li>SETTINGS BACKUP: Something went wrong while writing the backup file to '/);

  // The control: with the directory back, the same request makes one.
  const made = await make(request);
  expect(made.body.success, JSON.stringify(made)).toBe(true);
  const added = names().filter((n) => !before.includes(n));
  expect(added).toHaveLength(1);
  inPlayer('rm', '-f', `${DIR}/${added[0]}`);
});
