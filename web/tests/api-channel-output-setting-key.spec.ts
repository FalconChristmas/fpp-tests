import { test, expect } from './fixtures';

// /api/channel/output/{file} reads and writes the channel output/input config
// files and nothing else, and the settings API does not move the places FPP
// keeps its files in or sends its statistics to.

const KEY = 'fppTestsNotAnOutput';                     // a settings key that is not an output file
const NAME = 'fpp-tests-not-an-output.json';           // under the config directory
const FULL = `/home/fpp/media/config/${NAME}`;

const FILES = ['channelOutputsJSON', 'co-other', 'co-pixelStrings', 'co-bbbStrings', 'co-pwm',
  'universeOutputs', 'universeInputs', 'dmxInputs'];

test('every channel output and input file can be read', async ({ request }) => {
  for (const file of FILES) {
    const r = await request.get(`/api/channel/output/${file}`);
    // 404 "File not found" is a known file that has not been saved yet.
    expect((await r.json()).status, file).toBe(r.status() === 404 ? 'ERROR: File not found' : 'OK');
  }
});

test('a real output file is saved and read back', async ({ request }) => {
  const url = '/api/channel/output/co-pwm';
  const before = await request.get(url);
  const body = before.ok() ? await before.json() : null;
  try {
    const r = await request.post(url, { data: { channelOutputs: [], fppTests: 'saved' } });
    expect(r.ok(), await r.text()).toBe(true);
    expect(await (await request.get(url)).json()).toMatchObject({ status: 'OK', fppTests: 'saved' });
  } finally {
    if (body) {
      delete body.status;
      await request.post(url, { data: body });
    } else {
      await request.delete('/api/configfile/co-pwm.json');
    }
  }
});

test('a setting that is not an output file is neither written nor read', async ({ request }) => {
  const config = `/api/configfile/${NAME}`;
  await request.delete(config);                        // left by a run that was stopped
  try {
    expect((await request.put(`/api/settings/${KEY}`, { data: Buffer.from(FULL) })).ok()).toBe(true);

    const save = await request.post(`/api/channel/output/${KEY}`, { data: { fppTests: 'written' } });
    expect((await save.json()).status).toBe(`ERROR file not supported: ${KEY}`);
    expect((await request.get(config)).status(), 'nothing was written').toBe(404);

    // With the file there, the read is refused too.
    expect((await request.post(config, { data: { fppTests: 'private' } })).ok()).toBe(true);
    expect((await request.get(config)).status()).toBe(200);
    const read = await request.get(`/api/channel/output/${KEY}`);
    expect(await read.json()).toEqual({ status: `Invalid file ${KEY}` });
    // Nor is another player asked for it: nothing answers at this address.
    const remote = await request.get(`/api/channel/output/${KEY}?ip=192.0.2.1`);
    expect(await remote.json()).toEqual({ status: `Invalid file ${KEY}` });
  } finally {
    await request.put(`/api/settings/${KEY}`, { data: Buffer.from('') });
    await request.delete(config);
  }
});

// Each is sent the value it already has, so a player that takes it is unharmed.
const MEDIA = '/home/fpp/media';
for (const [name, value] of [
  ['mediaDirectory', MEDIA],
  ['musicDirectory', `${MEDIA}/music`],
  ['eventDirectory', `${MEDIA}/events`],
  ['videoDirectory', `${MEDIA}/videos`],
  ['sequenceDirectory', `${MEDIA}/sequences`],
  ['playlistDirectory', `${MEDIA}/playlists`],
  ['effectDirectory', `${MEDIA}/effects`],
  ['logDirectory', `${MEDIA}/logs`],
  ['uploadDirectory', `${MEDIA}/upload`],
  ['uploadDirectory%20', `${MEDIA}/upload`],           // names are trimmed when read
  ['pluginDirectory', `${MEDIA}/plugins`],
  ['scriptDirectory', `${MEDIA}/scripts`],
  ['exim4Directory', `${MEDIA}/exim4`],
  ['settingsFile', `${MEDIA}/settings`],
  ['universeFile', `${MEDIA}/universes`],
  ['scheduleFile', `${MEDIA}/schedule`],
  ['bytesFile', `${MEDIA}/bytesReceived`],
  ['outputProcessorsFile', `${MEDIA}/config/outputprocessors.json`],
  ['statsFile', '/tmp/fpp_stats.json'],
  ['fppDir', '/opt/fpp'],
  ['fppBinDir', '/opt/fpp/src'],
  ['wwwDir', '/opt/fpp/www'],
  ['statsPublishUrl', 'https://fppstats.falconchristmas.com/api/upload'],
]) {
  test(`the settings API does not change ${name}`, async ({ request }) => {
    const r = await request.put(`/api/settings/${name}`, { data: Buffer.from(value) });
    expect(r.status()).toBe(400);
    expect((await r.json()).status).toBe('ERROR');
  });
}
