import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { container, inPlayer } from './container';
import { keepingFile, php } from './privacy-helpers';
import { MEDIA, exists, putFile, readFile } from './settings-file';
import { StandIn } from './standin-http';

// The file API and upload endpoint where something is not as usual: a wrong
// directory or name, a plugin's folder that cannot be used, a browser that
// has the file already, several files in one upload.

test.skip(!container, 'seeds files inside the run-web.sh container');

const json = async (r: Awaited<ReturnType<APIRequestContext['get']>>) => [r.status(), await r.json()] as const;

test('making or removing a folder says what is wrong with the request', async ({ request }) => {
  const [make, remove] = [(p: string) => request.post(`/api/dir/${p}`), (p: string) => request.delete(`/api/dir/${p}`)];
  for (const ask of [make, remove]) {
    expect((await json(await ask('sequences/fpp-tests$x')))[1].status).toBe('Invalid subdirectory name');
    expect((await json(await ask('nowhere/fpp-tests')))[1].status).toBe('Invalid Directory');
  }
  expect((await json(await remove('sequences/fpp-tests-none')))[1].status).toBe("Subdirectory 'fpp-tests-none' does not exist");
  expect((await json(await request.get('/api/files/nowhere')))[1]).toEqual({ status: 'Invalid Directory' });
  expect((await json(await request.delete('/api/backups/configuration/nowhere/fpp-tests.json')))[1].Status).toBe('Invalid Directory');
});

test('a file of a directory that does not exist is not found', async ({ request }) => {
  test.fail(true, 'GET /api/file/<unknown directory>/<file> answers an empty 200, a file of no bytes (FUTURE.md)');
  expect((await request.get('/api/file/nowhere/fpp-tests.txt')).status()).toBe(404);
});

test('a file that does not exist in a directory that does is not found', async ({ request }) => {
  expect((await request.get('/api/file/music/fpp-tests-none.txt')).status()).toBe(404);
});

test("another FPP's backup drive is listed by asking it", async ({ request }) => {
  const peer = StandIn.sibling('backuppeer', { '/api/backups/list/sda1': { json: ['/', 'fpp-tests-peer'] } });
  try {
    peer.start();
    expect(await json(await request.get(`/api/backups/list/sda1?ip=${peer.address}`))).toEqual([200, ['/', 'fpp-tests-peer']]);
    expect(peer.requests().map((q) => `${q.method} ${q.path}`)).toEqual(['GET /api/backups/list/sda1']);
  } finally {
    peer.stop();
  }
});

test('a song in a sub-folder is listed with its length', async ({ request }) => {
  // The page can ask for the length of a file in the folder itself only.
  const DIR = `${MEDIA}/music/fpp-tests-sub`;
  await keepingFile(`${MEDIA}/config/media_durations.cache`, async () => {
    try {
      const data = Buffer.alloc(44 + 16000 * 3);
      data.write('RIFF', 0); data.writeUInt32LE(36 + 48000, 4); data.write('WAVEfmt ', 8); data.writeUInt32LE(16, 16);
      data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22); data.writeUInt32LE(8000, 24); data.writeUInt32LE(16000, 28);
      data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34); data.write('data', 36); data.writeUInt32LE(48000, 40);
      inPlayer('mkdir', '-p', DIR);
      putFile(`${DIR}/three.wav`, data);
      putFile(`${MEDIA}/music/fpp-tests-top.wav`, data);
      const list = async () => Object.fromEntries((await json(await request.get('/api/files/music')))[1].files
        .map((f: { name: string; playtimeSeconds: string | null }) => [f.name, f.playtimeSeconds]));
      const first = await list();
      expect(first['fpp-tests-sub/three.wav']).toMatch(/0?3s?$/);
      // Its length is asked for later, by the page.
      expect(first['fpp-tests-top.wav']).toBeNull();
      expect(readFile(`${MEDIA}/config/media_durations.cache`)).toContain('three.wav');
    } finally {
      inPlayer('rm', '-rf', DIR, `${MEDIA}/music/fpp-tests-top.wav`);
    }
  });
});

test.describe("a plugin's own files", () => {
  const PLUGIN = `${MEDIA}/plugins/fpp-tests-edge`;
  test.beforeEach(() => {
    inPlayer('mkdir', '-p', PLUGIN);
    putFile(`${PLUGIN}/pluginInfo.json`, JSON.stringify({
      name: 'fpp-tests-edge', repoName: 'fpp-tests-edge',
      fileExtensions: { '.fpptestsdot': { folder: './music/' }, '.fpptestsabs': { folder: '/tmp' }, '.fpptestsbusy': { folder: 'music' } },
    }));
  });
  test.afterEach(() => {
    inPlayer('sh', '-c', `rm -rf ${PLUGIN} ${MEDIA}/upload/fpp-tests.fpptests* ${MEDIA}/music/fpp-tests.fpptests* /tmp/fpp-tests.fpptests*`);
  });

  test('an upload goes to a folder of the media directory, or stays where it is', async ({ request }) => {
    const move = async (ext: string) => {
      putFile(`${MEDIA}/upload/fpp-tests.${ext}`, 'x');
      return (await json(await request.post(`/api/file/move/fpp-tests.${ext}`)))[1].status;
    };
    expect(await move('fpptestsdot')).toBe('OK');
    expect(exists(`${MEDIA}/music/fpp-tests.fpptestsdot`)).toBe(true);
    expect(await move('fpptestsabs')).not.toBe('OK');
    expect(exists('/tmp/fpp-tests.fpptestsabs')).toBe(false);
    expect(exists(`${MEDIA}/upload/fpp-tests.fpptestsabs`)).toBe(true);
    // Something is in the way: not lost, and not said to be done.
    inPlayer('mkdir', '-p', `${MEDIA}/music/fpp-tests.fpptestsbusy/x`);
    expect(await move('fpptestsbusy')).not.toBe('OK');
    expect(exists(`${MEDIA}/upload/fpp-tests.fpptestsbusy`)).toBe(true);
  });

  test('details are not asked of something that cannot be a plugin', async ({ request }) => {
    const r = await request.get('/api/file/info/.fpp-tests/.x/file.x');
    expect(await json(r)).toEqual([404, { status: 'Invalid plugin' }]);
  });
});

test('a song the browser has already is not sent again', async ({ request }) => {
  const FILE = `${MEDIA}/music/fpp-tests-again.mp3`;
  putFile(FILE, 'fpp-tests song');
  inPlayer('touch', '-d', '2025-01-01', FILE);
  try {
    const first = await request.get('/api/file/Music/fpp-tests-again.mp3?play=1');
    expect(await first.text()).toBe('fpp-tests song');
    const etag = first.headers().etag;
    expect(etag).toBeTruthy();
    const again = await request.get('/api/file/Music/fpp-tests-again.mp3?play=1', { headers: { 'If-None-Match': etag } });
    expect([again.status(), await again.text()]).toEqual([304, '']);
    putFile(FILE, 'another song');
    const changed = await request.get('/api/file/Music/fpp-tests-again.mp3?play=1', { headers: { 'If-None-Match': etag } });
    expect([changed.status(), await changed.text()]).toEqual([200, 'another song']);
  } finally {
    inPlayer('rm', '-f', FILE);
  }
});

test('several files in one upload are each stored or refused', async ({ request, baseURL }) => {
  const names = ['fpp-tests-1.txt', 'fpp-tests-2.phtml', 'htaccess', 'fpp-tests-3.txt'];
  const form = new FormData();
  for (const n of names) form.append('myfile[]', new Blob([n]), n);
  try {
    const r = await request.fetch(new URL('/jqupload.php', baseURL).href, { method: 'POST', multipart: form });
    const refused = { 'jquery-upload-file-error': 'File type not allowed' };
    expect(JSON.parse(await r.text())).toEqual(['fpp-tests-1.txt', refused, refused, 'fpp-tests-3.txt']);
    expect(names.map((n) => exists(`${MEDIA}/upload/${n}`))).toEqual([true, false, false, true]);
    expect(readFile(`${MEDIA}/upload/fpp-tests-3.txt`)).toBe('fpp-tests-3.txt');
  } finally {
    inPlayer('rm', '-f', ...names.map((n) => `${MEDIA}/upload/${n}`));
  }
});

test('a config file that cannot be written is an error, and leaves what was there', async ({ request }) => {
  const DIR = `${MEDIA}/config/fpp-tests-dir`;
  inPlayer('mkdir', '-p', `${DIR}/inside`);
  try {
    const r = await request.post('/api/configfile/fpp-tests-dir', { data: 'x', headers: { 'Content-Type': 'text/plain' } });
    expect((await r.json())).toMatchObject({ Status: 'Error', Message: 'Unable to write file' });
    expect(exists(`${DIR}/inside`)).toBe(true);
    expect(inPlayer('sh', '-c', `ls ${MEDIA}/config | grep fpp-tests || true`).trim(), 'its temporary file is left').toBe('fpp-tests-dir');
  } finally {
    inPlayer('sh', '-c', `rm -rf ${MEDIA}/config/fpp-tests-dir*`);
  }
});

test("the log zip has an old player's output files as they are", () => {
  // CSV, which the scrubbing of the JSON and settings files would garble.
  const FILE = `${MEDIA}/channelremap`;
  return keepingFile(FILE, async () => {
    putFile(FILE, '1,2,100,\n5,9,3,\n');
    const out = php(`
chdir('/opt/fpp/www/api'); require_once 'controllers/files.php';
$n = tempnam('/tmp', 'fpp-tests'); $z = new ZipArchive; $z->open($n, ZipArchive::OVERWRITE); ZipConfigs($z); $z->close();
$z->open($n); echo json_encode(array($z->getFromName('channelremap'), $z->getFromName('settings') !== false)); unlink($n);`);
    expect(JSON.parse(out)).toEqual(['1,2,100,\n5,9,3,\n', true]);
  });
});

test('a playlist file that is not JSON is an error, not an empty playlist', async ({ request }) => {
  const FILE = `${MEDIA}/playlists/fpp-tests-broken.json`;
  await keepingFile(FILE, async () => {
    putFile(FILE, '{"name": "fpp-tests-broken", "mainPl');
    expect(await json(await request.get('/api/playlist/fpp-tests-broken')))
      .toEqual([500, { Status: 'Error', Message: 'Playlist could not be read: fpp-tests-broken' }]);
  });
});

test('repeat takes yes or no only', async ({ request }) => {
  const [, body] = await json(await request.post('/api/playlist/repeat/maybe'));
  expect(body).toEqual({ Status: 'Error', Message: 'Repeat must be one of true, false, 1 or 0.' });
});

test('proxies without a host are passed over, and a description that is not text is dropped', async ({ request }) => {
  await keepingFile(`${MEDIA}/config/proxy-config.conf`, async () => {
    const [status, list] = await json(await request.post('/api/proxies', { data: [
      { description: 'no host' }, { host: '192.0.2.21', description: ['a', 'list'] }, { host: '192.0.2.22', description: 'yard' },
    ] }));
    expect(status).toBe(200);
    expect(list).toEqual([{ host: '192.0.2.21', description: '' }, { host: '192.0.2.22', description: 'yard' }]);
    await expect.poll(async () => (await request.get('/api/proxies').catch(() => null))?.status(), { timeout: 15_000 }).toBe(200);
  });
  inPlayer('sh', '-c', '/opt/fpp/scripts/common gracefullyReloadApacheConf >/dev/null 2>&1 || true');
  await expect.poll(async () => (await request.get('/api/proxies').catch(() => null))?.status(), { timeout: 15_000 }).toBe(200);
});

test('a peer is asked to reboot or restart with the one request it needs', async ({ request }) => {
  const ok = { json: { status: 'OK' } };
  const peer = StandIn.sibling('actionpeer', { '/api/system/reboot': ok, '/api/system/fppd/restart': ok });
  try {
    peer.start();
    for (const action of ['reboot', 'restartFppd']) {
      const r = await request.post(`/api/remoteAction?ip=${peer.address}&action=${action}`);
      expect([r.status(), await r.json()]).toEqual([200, { status: 'OK' }]);
    }
    expect(peer.requests().map((q) => `${q.method} ${q.path}`)).toEqual(['POST /api/system/reboot', 'POST /api/system/fppd/restart']);
  } finally {
    peer.stop();
  }
});
