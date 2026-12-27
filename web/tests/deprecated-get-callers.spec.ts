import { test, expect } from './fixtures';
import { container, inPlayer } from './container';

// Which caller a deprecated state-changing GET is logged under, so it can be
// found before FPP 11 refuses it: the client a proxy passes on, and the
// remote actions among api/remoteAction's reads.  (The line's time:
// deprecated-get-log-zone.spec.ts.)

test.skip(!container, 'reads fppd.log in the run-web.sh container');

const LOG = '/home/fpp/media/logs/fppd.log';
const forget = () => inPlayer('rm', '-rf', '/tmp/fpp-deprecated-get');
const lines = (route: string) => inPlayer('sh', '-c', `cat ${LOG}`).split('\n').filter((l) => l.includes(`Deprecated: GET ${route} `));
test.beforeEach(forget);
test.afterEach(forget);

test('a deprecated GET through a proxy names the client behind it, once an hour each', async ({ request }) => {
  const stop = (from: string) => request.get('/api/playlists/stop', { headers: { 'X-Forwarded-For': from, 'User-Agent': 'fpp-tests\u00e9agent' } });
  const before = lines('/api/playlists/stop').length;
  expect((await stop('192.0.2.61')).headers()['deprecation']).toBe('true');
  await stop('192.0.2.61');
  await stop('192.0.2.62');
  const added = lines('/api/playlists/stop').slice(before);
  expect(added.map((l) => / from \S+ for (\S+) \(/.exec(l)?.[1])).toEqual(['192.0.2.61', '192.0.2.62']);
});

test('rebooting a remote by GET is marked, and reading from one is not', async ({ request }) => {
  // No such remote: nothing is rebooted.
  const ask = async (action: string) => (await request.get(`/api/remoteAction?action=${action}&ip=fpp-tests.invalid`, { timeout: 60_000 })).headers()['deprecation'];
  const before = lines('/api/remoteAction?action=reboot').length;
  expect(await ask('reboot')).toBe('true');
  expect(await ask('updateLog')).toBeUndefined();
  expect(lines('/api/remoteAction?action=reboot').length).toBe(before + 1);
});
