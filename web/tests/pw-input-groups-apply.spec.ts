import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { container, inPlayer } from './container';
import { settleAfterApply } from './pipewire-conf';
import { CONFIG, cleanupPipeWire, exists, readFile, standInAt, writeFile } from './pw-helpers';
import { realSystemctl, standInSystemctl } from './pw-systemctl';
import { denying, preloadDeny, unpreloadDeny } from './fakedeny';
import { setSettingInFile, settingInFile, snapshotSettings } from './settings-file';

// What Save & Apply on the Input Mixing page (POST
// /api/pipewire/audio/input-groups/apply) does to the show and to the graph
// besides generating the config (pw-input-groups-conf.spec.ts): it restarts
// PipeWire and fppd, so a playlist that was playing has to come back.  The
// player has no systemd, so systemctl is pw-systemctl.ts's stand-in, and no
// PipeWire need run: the playlist is a sequence's.

test.skip(!container, 'replaces systemctl inside the run-web.sh container');
test.describe.configure({ timeout: 240_000 });

const INPUT = `${CONFIG}/pipewire-input-groups.json`;
const LIVE = '/etc/pipewire/pipewire.conf.d/96-fpp-input-groups.conf';
const CACHED = `${CONFIG}/pipewire-input-groups.conf`;
const SEQ = 'fpp-tests-igapply.fseq';
const PLAYLIST = 'fpp-tests-igapply';

let restoreSettings: () => void;
test.beforeEach(async ({ request }) => {
  restoreSettings = snapshotSettings();
  setSettingInFile('MediaBackend', 'pipewire');
  standInSystemctl();
  // What the buses feed: one that feeds nothing is left out of the config.
  writeFile(`${CONFIG}/pipewire-audio-groups.json`, { groups: [{ id: 1, name: 'Out', enabled: true, channels: 2, members: [] }] });
  // FSEQ v1, 3 channels, 2400 frames of 50 ms: two minutes.
  const header = Buffer.alloc(28);
  header.write('PSEQ', 0, 'latin1');
  header.writeUInt16LE(28, 4);
  header.writeUInt8(1, 7);
  header.writeUInt16LE(28, 8);
  header.writeUInt32LE(3, 10);
  header.writeUInt32LE(2400, 14);
  header.writeUInt8(50, 18);
  const b64 = header.toString('base64');
  inPlayer('sh', '-c', `(echo ${b64} | base64 -d; head -c 7200 /dev/zero) > /home/fpp/media/sequences/${SEQ}`);
  const saved = await request.post(`/api/playlist/${PLAYLIST}`, { data: {
    name: PLAYLIST, desc: '', repeat: 0, loopCount: 0, leadIn: [], leadOut: [],
    mainPlaylist: [{ type: 'sequence', enabled: 1, playOnce: 0, sequenceName: SEQ }] } });
  expect(saved.ok()).toBe(true);
});
test.afterEach(async ({ request }) => {
  await request.post('/api/command', { data: { command: 'Stop Now', args: [] } });
  realSystemctl();
  cleanupPipeWire();
  await request.delete(`/api/playlist/${PLAYLIST}`);
  inPlayer('rm', '-f', `/home/fpp/media/sequences/${SEQ}`);
  restoreSettings();
  await settleAfterApply(request);
});

const bus = (id: number, name: string, enabled = true) => ({ id, name, enabled, channels: 2, outputs: [1],
  members: [{ type: 'fppd_stream', sourceId: 'fppd_stream_1' }] });

async function saveAndApply(request: APIRequestContext, inputGroups: unknown[]) {
  const save = await request.post('/api/pipewire/audio/input-groups', { data: { inputGroups } });
  expect(save.ok(), await save.text()).toBe(true);
  const r = await request.post('/api/pipewire/audio/input-groups/apply', { timeout: 120_000 });
  expect(r.ok(), await r.text()).toBe(true);
  await settleAfterApply(request);
  return r.json();
}

const status = async (request: APIRequestContext) => (await request.get('/api/fppd/status')).json();
const playing = async (request: APIRequestContext) => {
  const s = await status(request);
  return `${s.status_name} ${s.current_playlist?.playlist ?? ''}`;
};
// A restart of fppd starts its uptime again.
const uptime = async (request: APIRequestContext) => (await status(request)).uptimeTotalSeconds as number;

async function startShow(request: APIRequestContext) {
  await request.post('/api/command', { data: { command: 'Start Playlist', args: [PLAYLIST, 'true', 'false'] } });
  await expect.poll(() => playing(request), { timeout: 10_000 }).toBe(`playing ${PLAYLIST}`);
}

// fppd's own restart, which keeps its PID: the container ends with that.
async function restartFppd(request: APIRequestContext) {
  await request.post('/api/command', { data: { command: 'Restart FPPD', args: [] } }).catch(() => {});
  await settleAfterApply(request);
}

// Regression: fpp f433c939e.
test('a playlist that is playing plays again after the input groups are applied', async ({ request }) => {
  await startShow(request);
  await expect.poll(() => uptime(request), { timeout: 60_000 }).toBeGreaterThan(20);
  await saveAndApply(request, [bus(1, 'Show Bus')]);
  // fppd did restart, which is what the playlist had to come back from.
  expect(await uptime(request)).toBeLessThan(20);
  await expect.poll(() => playing(request), { timeout: 15_000 }).toBe(`playing ${PLAYLIST}`);
  expect((await status(request)).repeat_mode, 'it no longer repeats').toBe(1);
});

// Regression: fpp f433c939e.
test('a playlist that is playing plays again with outputs that take a moment to shut down', async ({ request }) => {
  // The old fppd answers until they have, and was taken for the new one: the
  // playlist was started before that was there, and so not at all.
  const url = '/api/channel/output/universeOutputs';
  const r = await request.get(url);
  const text = r.ok() ? await r.text() : '';
  const before = text.includes('channelOutputs') ? text : '{"channelOutputs": []}';
  setSettingInFile('alwaysTransmit', '1');
  await request.post(url, { data: { channelOutputs: [{ type: 'universes', enabled: 1, interface: 'eth0', startChannel: 1, channelCount: -1,
    universes: [{ active: 1, description: '', id: 1, startChannel: 1, channelCount: 512, universeCount: 100, type: 1,
      address: '192.0.2.9', priority: 0 }] }] } });
  try {
    await restartFppd(request);
    for (let i = 0; i < 3; i++) {
      await startShow(request);
      await saveAndApply(request, [bus(1, `Show Bus ${i}`)]);
      await expect.poll(() => playing(request), { timeout: 5_000, message: `apply ${i + 1}` }).toBe(`playing ${PLAYLIST}`);
      await request.post('/api/command', { data: { command: 'Stop Now', args: [] } });
      await expect.poll(async () => (await status(request)).status_name).toBe('idle');
    }
  } finally {
    await request.post(url, { data: Buffer.from(before) });
    await restartFppd(request);
  }
});

// Schedules the playlist, and puts the schedule back afterwards.
async function withSchedule(request: APIRequestContext, entry: object, body: () => Promise<void>) {
  const before = await (await request.get('/api/schedule')).text();
  const reload = async (data: string) => {
    expect((await request.post('/api/schedule', { data: Buffer.from(data), headers: { 'Content-Type': 'application/json' } })).ok()).toBe(true);
    await request.post('/api/schedule/reload');
  };
  const year = new Date().getFullYear();
  try {
    await reload(JSON.stringify([{ enabled: 1, sequence: 0, day: 7, playlist: PLAYLIST, startTime: '00:00:00', endTime: '24:00:00',
      startDate: `${year - 1}-01-01`, endDate: `${year + 1}-12-31`, repeat: 1, stopType: 0, ...entry }]));
    await body();
  } finally {
    await reload(before);
    // fppd does not start a show again that was stopped by hand, nor for the next test.
    await request.post('/api/command', { data: { command: 'Stop Now', args: [] } });
    await restartFppd(request);
  }
}
const scheduledShow = async (request: APIRequestContext) => {
  const s = await status(request);
  return `${s.scheduler.status} ${s.current_playlist?.playlist ?? ''} ${s.scheduler.currentPlaylist?.scheduledEndTime ?? ''}`;
};

// Regression: fpp f433c939e.
test('a scheduled playlist started ahead of its time plays on after an apply', async ({ request }) => {
  // fppd starts one again as it comes back only once its time has come.
  const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
  await withSchedule(request, { startDate: day(2), endDate: day(4) }, async () => {
    expect((await status(request)).status_name).toBe('idle');
    await expect.poll(async () => {
      await request.post('/api/command', { data: { command: 'Start Next Scheduled Item', args: [] } });
      return scheduledShow(request);
    }, { timeout: 20_000, intervals: [3000] }).toMatch(new RegExp(`^playing ${PLAYLIST} \\d+$`));
    await expect.poll(() => uptime(request), { timeout: 60_000 }).toBeGreaterThan(20);
    await saveAndApply(request, [bus(1, 'Show Bus')]);
    await expect.poll(() => playing(request), { timeout: 15_000 }).toBe(`playing ${PLAYLIST}`);
    // Not for ever: nothing stops it at its end now.
    expect((await status(request)).repeat_mode).toBe(0);
  });
});

// Regression: fpp f433c939e.
test('a scheduled playlist plays on through a change of Media Backend that restarts nothing', async ({ request }) => {
  setSettingInFile('MediaBackend', 'pipewire-simple');
  writeFile(INPUT, { inputGroups: [bus(1, 'Show Bus')] });
  // It restarts fppd only if the config changed, which here it says it did not.
  standInAt('/opt/fpp/src/fppinit', 'exit 0\n');
  await withSchedule(request, {}, async () => {
    await expect.poll(() => scheduledShow(request), { timeout: 20_000 }).toMatch(new RegExp(`^playing ${PLAYLIST} \\d+$`));
    const was = await scheduledShow(request);
    const r = await request.put('/api/settings/MediaBackend', { data: 'pipewire', timeout: 120_000 });
    expect(r.ok(), await r.text()).toBe(true);
    expect(settingInFile('PipeWireSinkName')).toBe('fpp_input_show_bus');
    expect(await scheduledShow(request)).toBe(was);
  });
});

// Regression: fpp f433c939e.
test('a scheduled playlist that is playing still ends as scheduled after an apply', async ({ request }) => {
  const scheduled = () => scheduledShow(request);
  await withSchedule(request, {}, async () => {
    await expect.poll(scheduled, { timeout: 20_000 }).toMatch(new RegExp(`^playing ${PLAYLIST} \\d+$`));
    const was = await scheduled();
    await expect.poll(() => uptime(request), { timeout: 60_000 }).toBeGreaterThan(20);
    await saveAndApply(request, [bus(1, 'Show Bus')]);
    expect(await uptime(request)).toBeLessThan(20);
    await expect.poll(scheduled, { timeout: 20_000 }).toBe(was);
  });
});

test('a disabled input group is left out, and does not take the media stream from an enabled one', async ({ request }) => {
  await saveAndApply(request, [bus(1, 'Old Bus', false), bus(2, 'New Bus')]);
  const conf = readFile(LIVE);
  expect(conf).toContain('fpp_input_new_bus');
  expect(conf).not.toContain('fpp_input_old_bus');
  // The sink fppd plays media to, which has to be one the graph has.
  expect(settingInFile('PipeWireSinkName')).toBe('fpp_input_new_bus');
});

for (const how of ['the last input group is deleted', 'there is no input groups file'] as const) {
  test(`when ${how}, Apply takes the old mix buses out of PipeWire's config`, async ({ request }) => {
    await saveAndApply(request, [bus(1, 'Show Bus')]);
    expect(readFile(LIVE)).toContain('fpp_input_show_bus');
    expect(exists(CACHED)).toBe(true);
    let answer;
    if (how === 'the last input group is deleted') {
      answer = await saveAndApply(request, []);
    } else {
      inPlayer('rm', '-f', INPUT);
      const r = await request.post('/api/pipewire/audio/input-groups/apply', { timeout: 120_000 });
      answer = await r.json();
      await settleAfterApply(request);
    }
    expect(answer).toEqual({ status: 'OK', message: 'Input groups cleared, PipeWire restarted' });
    expect(exists(LIVE), 'PipeWire still has the deleted buses').toBe(false);
    // The copy pipewire_diagnostics.sh compares the live one with.
    expect(exists(CACHED), 'the copy under config/ still has the deleted buses').toBe(false);
  });
}

// Regression: fpp f433c939e.
test('a playlist that is playing plays again after the last input group is deleted', async ({ request }) => {
  await saveAndApply(request, [bus(1, 'Show Bus')]);
  await startShow(request);
  await saveAndApply(request, []);
  await expect.poll(() => playing(request), { timeout: 15_000 }).toBe(`playing ${PLAYLIST}`);
});

// Regression: fpp f433c939e.
test('a playlist that is playing plays again after the last output group is deleted', async ({ request }) => {
  await startShow(request);
  await expect.poll(() => uptime(request), { timeout: 60_000 }).toBeGreaterThan(20);
  writeFile(`${CONFIG}/pipewire-audio-groups.json`, { groups: [] });
  const r = await request.post('/api/pipewire/audio/groups/apply', { timeout: 120_000 });
  expect((await r.json()).message).toContain('Audio groups cleared');
  await settleAfterApply(request);
  expect(await uptime(request), 'fppd did not restart').toBeLessThan(20);
  await expect.poll(() => playing(request), { timeout: 15_000 }).toBe(`playing ${PLAYLIST}`);
});

// Regression: fpp f433c939e.
test('a playlist that is playing plays again after VBAN streams are applied, and after they are deleted', async ({ request }) => {
  const stream = { name: 'fpptests', mode: 'send', destIP: '192.0.2.5', port: 6980, enabled: true };
  await startShow(request);
  for (const instances of [[stream], []]) {
    await expect.poll(() => uptime(request), { timeout: 60_000 }).toBeGreaterThan(20);
    const saved = await request.post('/api/pipewire/vban/instances', { data: { instances } });
    expect(saved.ok(), await saved.text()).toBe(true);
    const r = await request.post('/api/pipewire/vban/apply', { timeout: 120_000 });
    expect((await r.json()).message).toContain('PipeWire restarted');
    await settleAfterApply(request);
    expect(await uptime(request), 'fppd did not restart').toBeLessThan(20);
    await expect.poll(() => playing(request), { timeout: 15_000 }).toBe(`playing ${PLAYLIST}`);
  }
});

test('with the last input group deleted, fppd is not left playing to it', async ({ request }) => {
  test.fail(true, 'the cleared path leaves PipeWireSinkName at the deleted input group (FUTURE.md)');
  await saveAndApply(request, [bus(1, 'Show Bus')]);
  expect(settingInFile('PipeWireSinkName')).toBe('fpp_input_show_bus');
  await saveAndApply(request, []);
  expect(settingInFile('PipeWireSinkName')).not.toBe('fpp_input_show_bus');
});

test("a group that feeds no output group is left out of PipeWire's config, and fppd is not pointed at it", async ({ request }) => {
  test.fail(true, 'PipeWireSinkName is set to the first enabled group with the stream, in the config or not (FUTURE.md)');
  await saveAndApply(request, [{ ...bus(1, 'Loose Bus'), outputs: [] }]);
  expect(readFile(LIVE)).toContain('Loose Bus (SKIPPED');
  expect(settingInFile('PipeWireSinkName')).not.toBe('fpp_input_loose_bus');
});

test.describe('a groups file that cannot be read', () => {
  test.beforeAll(() => preloadDeny());
  test.afterAll(() => unpreloadDeny());

  for (const [what, file, live] of [
    ['input', 'pipewire-input-groups', LIVE],
    ['audio', 'pipewire-audio-groups', '/etc/pipewire/pipewire.conf.d/97-fpp-audio-groups.conf'],
  ] as const) {
    test(`is an error for the ${what} groups, and the working config stays`, async ({ request }) => {
      const json = `${CONFIG}/${file}.json`;
      writeFile(json, { inputGroups: [], groups: [] });
      writeFile(live, '# fpp-tests working config\n');
      writeFile(`${CONFIG}/${file}.conf`, '# fpp-tests working config\n');
      await startShow(request);
      await denying({ read: [json] }, async () => {
        const r = await request.post(`/api/pipewire/audio/${what === 'input' ? 'input-groups' : 'groups'}/apply`, { timeout: 120_000 });
        expect(r.status(), await r.text()).toBe(500);
        expect(await r.json()).toEqual({ status: 'ERROR',
          message: `${file}.json could not be read; the current PipeWire configuration was left in place.` });
      });
      expect(readFile(live)).toBe('# fpp-tests working config\n');
      expect(readFile(`${CONFIG}/${file}.conf`)).toBe('# fpp-tests working config\n');
      // Nor was the show stopped for it.
      expect(await playing(request)).toBe(`playing ${PLAYLIST}`);
    });
  }
});
