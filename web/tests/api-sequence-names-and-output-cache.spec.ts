import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { exists, putFile, readFile } from './settings-file';

// Small answers scripts and other players rely on: a sequence name that names
// no sequence, and an output file asked for again.

test.skip(!container, 'writes files inside the run-web.sh container');

test('a sequence that is not there is refused, and one that is no file name starts nothing', async ({ request }) => {
  for (const name of ['fpp-tests-not-there', 'fpp-tests-not-there.fseq', 'fpp-tests-not-there.eseq']) {
    expect((await request.get(`/api/sequence/${name}`)).status(), name).toBe(404);
  }
  // One that could be in another folder is no name at all, there or not.
  expect((await request.get('/api/sequence/fpp-tests%5Cx')).status()).toBe(400);
  expect(await (await request.get('/api/sequence/fpp-tests%5Cx/start/5')).json()).toEqual({ status: 'ERROR: Invalid sequence name' });
  expect((await (await request.get('/api/fppd/status')).json()).status_name).toBe('idle');
});

test('an outputs file is only sent again once it has changed', async ({ request }) => {
  const FILE = '/home/fpp/media/config/co-other.json', URL = '/api/channel/output/co-other';
  const kept = exists(FILE) ? readFile(FILE) : null;
  try {
    putFile(FILE, '{"channelOutputs": []}');
    inPlayer('touch', '-d', '1 hour ago', FILE);
    const first = await request.get(URL);
    expect(await first.json()).toEqual({ channelOutputs: [], status: 'OK' });
    const headers = { 'If-None-Match': first.headers()['etag'] };
    expect(headers['If-None-Match']).toBeTruthy();
    expect((await request.get(URL, { headers })).status()).toBe(304);
    // A save answers with the file, even one that saves what the caller has.
    const body = { channelOutputs: [{ type: 'DMX-Open', enabled: 0 }] };
    const save = (h = {}) => request.post(URL, { data: body, headers: h });
    expect((await (await save()).json()).channelOutputs).toHaveLength(1);
    // Newly written, a file's tag is made from what is in it.
    inPlayer('touch', '-d', '1 minute', FILE);
    const same = { 'If-None-Match': (await request.get(URL)).headers()['etag'] };
    expect((await request.get(URL, { headers: same })).status()).toBe(304);
    const saved = await save(same);
    expect(saved.status()).toBe(200);
    expect((await saved.json()).channelOutputs).toHaveLength(1);
    const after = await request.get(URL, { headers });
    expect(after.status()).toBe(200);
    expect((await after.json()).channelOutputs).toHaveLength(1);
  } finally {
    if (kept === null) inPlayer('rm', '-f', FILE); else putFile(FILE, kept);
  }
});
