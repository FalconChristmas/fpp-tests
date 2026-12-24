import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { container, inPlayer } from './container';
import { settleAfterApply } from './pipewire-conf';
import { CONFIG, cleanupPipeWire, exists, readFile, writeFile } from './pw-helpers';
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

test('a playlist that is playing plays again after the input groups are applied', async ({ request }) => {
  await startShow(request);
  await expect.poll(() => uptime(request), { timeout: 60_000 }).toBeGreaterThan(20);
  await saveAndApply(request, [bus(1, 'Show Bus')]);
  // fppd did restart, which is what the playlist had to come back from.
  expect(await uptime(request)).toBeLessThan(20);
  await expect.poll(() => playing(request), { timeout: 15_000 }).toBe(`playing ${PLAYLIST}`);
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

test('a playlist that is playing plays again after the last input group is deleted', async ({ request }) => {
  test.fail(true, 'the cleared path stops playback and never starts it again (FUTURE.md)');
  await saveAndApply(request, [bus(1, 'Show Bus')]);
  await startShow(request);
  await saveAndApply(request, []);
  await expect.poll(() => playing(request), { timeout: 15_000 }).toBe(`playing ${PLAYLIST}`);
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
