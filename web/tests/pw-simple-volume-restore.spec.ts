import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { settleAfterApply } from './pipewire-conf';
import { realSystemctl, standInSystemctl, systemctlCalls } from './pw-systemctl';
import { CONFIG, cleanupPipeWire, writeFile } from './pw-helpers';
import { listen, nullSink, sinkVolume, startPipeWire, stopPipeWire } from './pw-live';
import { setSettingInFile, snapshotSettings } from './settings-file';

// Regression: 47a0b9a0e ("restore group volumes from the config that
// describes the running graph").  After the audio stack restarts, the saved
// output group volumes are put back.  The PHP restore always read the
// Advanced mode's pipewire-audio-groups.json; on a Simple mode player that
// still had one from an earlier setup it set the volume of that config's
// group (fpp_group_main_output, which doesn't exist) and never the running
// fpp_group_default.  The restart here is System Health's
// (/api/pipewire/audio/services/restart, whose RestartPipeWireStack() runs
// the restore); systemctl is pw-systemctl.ts's stand-in, whose PipeWire
// units are the test's own daemons.  The fix's fppinit half
// (restorePipeWireVolumes(), at boot) isn't run here.

test.skip(!container, 'replaces systemctl and runs a real PipeWire inside the run-web.sh container');

// fppd, restarted with the stack, puts its master volume on the card sinks
// (fpp_alsa_*), as on a player.  The graph has to have one: with none, fppd
// falls back to the default sink, which was the group under test, and its
// write raced the restore's (the restore runs once fppd answers, fppd's
// volume worker whenever it gets there), so the group came back at the master
// level in some runs.  The master is a level nothing else writes, so the card
// reaching it says fppd's write has happened.
const MASTER = 80;
let master = 0;
let restoreSettings: () => void;
test.beforeEach(async ({ request }) => {
  master = (await (await request.get('/api/system/volume')).json()).volume;
  await request.post('/api/system/volume', { data: { volume: MASTER } });
  restoreSettings = snapshotSettings();
  standInSystemctl();
});

test.afterEach(async ({ request }) => {
  realSystemctl();
  stopPipeWire();
  cleanupPipeWire();
  inPlayer('rm', '-f', `${CONFIG}/pipewire-audio-groups-simple.json`);
  restoreSettings();
  await settleAfterApply(request);
  await request.post('/api/system/volume', { data: { volume: master } });
});

test("a Simple mode player gets its own group's volume back after an audio restart, not a leftover Advanced config's", async ({ request }) => {
  test.setTimeout(180_000);
  setSettingInFile('MediaBackend', 'pipewire-simple');
  writeFile(`${CONFIG}/pipewire-audio-groups-simple.json`, {
    groups: [{ id: 1, name: 'Default', enabled: true, volume: 60, channels: 2, members: [{ cardId: 'X', channels: 2 }] }],
  });
  // Left from an earlier Advanced setup.
  writeFile(`${CONFIG}/pipewire-audio-groups.json`, {
    groups: [{ id: 1, name: 'Main Output', enabled: true, volume: 30, channels: 2, members: [{ cardId: 'X', channels: 2 }] }],
  });
  // The running Simple graph's group sink and its member card, as the stack
  // brings them up: at full level.
  startPipeWire({ objects: [nullSink('fpp_group_default'), nullSink('fpp_alsa_x')] });
  expect(sinkVolume('fpp_group_default')).toBe(100);
  expect(sinkVolume('fpp_alsa_x')).toBe(100);

  const r = await request.post('/api/pipewire/audio/services/restart', { timeout: 120_000 });
  expect(r.ok(), await r.text()).toBe(true);
  // The control: the restart really restarted the stack (and the sinks came back at 100%).
  expect(systemctlCalls()).toContain('restart fpp-pipewire.service');
  // A suspended sink reports its old volume until it runs; keep them running.
  listen('fpp_group_default');
  listen('fpp_alsa_x');
  const volume = (sink: string) => () => { try { return sinkVolume(sink); } catch { return -1; } };
  // fppd's master has landed (on the card), so nothing is left to write the group after this.
  await expect.poll(volume('fpp_alsa_x'), { timeout: 30_000, message: "fppd's master volume never reached the card" }).toBe(MASTER);
  await expect.poll(volume('fpp_group_default'),
    { timeout: 15_000, message: 'the saved Simple mode volume was not put back' }).toBe(60);
});
