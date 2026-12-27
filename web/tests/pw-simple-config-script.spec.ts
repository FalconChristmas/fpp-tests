import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { CONFIG, cleanupPipeWire, exists, fakeSoundCards, hwParams, standInAplay } from './pw-helpers';
import { stopPipeWire } from './pw-live';
import { setSettingInFile, settingInFile, snapshotSettings } from './settings-file';

// scripts/apply_pipewire_simple_config, which boot runs so a player in Simple
// mode has its one output group before fppd starts: it names the sink for
// fppd, does nothing in another mode, and says so when there is no card.

test.skip(!container, 'runs the boot script inside the run-web.sh container');
test.describe.configure({ timeout: 180_000 });

const SIMPLE = `${CONFIG}/pipewire-audio-groups-simple.json`;
let restore: () => void;
test.beforeEach(() => {
  restore = snapshotSettings();
  inPlayer('rm', '-f', SIMPLE);
  setSettingInFile('PipeWireSinkName', undefined);
});
test.afterEach(() => {
  stopPipeWire();
  cleanupPipeWire();
  inPlayer('rm', '-f', SIMPLE);
  restore();
});

// `env`: the stand-in sound cards, for a command run outside the web server.
const run = (env = '') => inPlayer('sh', '-c', `${env} /opt/fpp/scripts/apply_pipewire_simple_config 2>&1; echo "exit $?"`);

test('in Simple mode it makes the group for the chosen card and names its sink', () => {
  fakeSoundCards([{ id: 'X' }]);
  standInAplay({ 'hw:X': hwParams() });
  setSettingInFile('MediaBackend', 'pipewire-simple');
  setSettingInFile('AudioOutput', '0');
  // A comment, as a hand edit leaves, is no setting.
  inPlayer('sh', '-c', "echo '# MediaBackend = \"alsa\"' >> /home/fpp/media/settings");
  const out = run('LD_PRELOAD=/tmp/fpp-tests-fakeasound.so');
  expect(out).toContain('exit 0');
  expect(settingInFile('PipeWireSinkName')).toBe('fpp_group_default');
  expect(exists(SIMPLE)).toBe(true);
});

test("in another mode it leaves everything alone", () => {
  for (const mode of ['pipewire', 'alsa']) {
    setSettingInFile('MediaBackend', mode);
    const out = run();
    expect(out, mode).toContain(`MediaBackend is '${mode}', not pipewire-simple`);
    expect(out, mode).toContain('exit 0');
    expect(exists(SIMPLE), mode).toBe(false);
    expect(settingInFile('PipeWireSinkName'), mode).toBeUndefined();
  }
});
