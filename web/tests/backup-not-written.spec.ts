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
  let failed;
  try {
    failed = await make(request);
  } finally {
    inPlayer('sh', '-c', `rm ${DIR} && mv ${ASIDE} ${DIR}`);
  }
  expect(failed.body.success, JSON.stringify(failed)).toBe(false);
  expect(names()).toEqual(before);

  // The control: with the directory back, the same request makes one.
  const made = await make(request);
  expect(made.body.success, JSON.stringify(made)).toBe(true);
  const added = names().filter((n) => !before.includes(n));
  expect(added).toHaveLength(1);
  inPlayer('rm', '-f', `${DIR}/${added[0]}`);
});
