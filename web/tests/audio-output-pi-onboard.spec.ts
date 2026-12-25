import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { container, inPlayer } from './container';
import { cleanupPipeWire, commandLog, fakeSoundCards, standInCommand, writeFile } from './pw-helpers';
import { setSettingInFile, settingInFile, snapshotSettings } from './settings-file';

// Picking a sound card (PUT /api/settings/AudioOutput, SetAudioOutput()) also
// points ALSA's default at it, takes the card's own volume control (a control
// the card doesn't have leaves the volume slider dead), and notes whether it
// is a Pi's onboard card.  The cards are fakes, amixer a stand-in, and the
// player says it is a Pi.

test.skip(!container, 'gives the run-web.sh container sound cards and a platform');

const PLATFORM = '/etc/fpp/platform', RC = '/root/.asoundrc', KEPT = '/tmp/fpp-tests-asoundrc';
let restore: () => void = () => {};
let platform = '';
test.beforeEach(() => {
  restore = snapshotSettings();
  platform = inPlayer('sh', '-c', `cat ${PLATFORM} 2>/dev/null; true`);
  inPlayer('sh', '-c', `mkdir -p /etc/fpp && echo 'Raspberry Pi' > ${PLATFORM}; rm -f ${KEPT}; [ ! -e ${RC} ] || cp -a ${RC} ${KEPT}`);
  // As etc/asoundrc.plain.
  writeFile(RC, 'pcm.!default {\n\ttype hw\n\tcard 0\n}\n\nctl.!default {\n\ttype hw\n\tcard 0\n}\n');
  // Not Simple mode, which builds PipeWire's graph too (pw-simple-audio-output.spec.ts).
  setSettingInFile('MediaBackend', 'pipewire');
  fakeSoundCards([{ id: 'Headphones', name: 'bcm2835 Headphones' }, { id: 'S3', name: 'Sound Blaster Play! 3' }]);
  writeFile('/tmp/fpp-tests-fakeasound/pcm', '00-00: bcm2835 Headphones : bcm2835 Headphones : playback 8\n' +
    '01-00: USB Audio : USB Audio : playback 1 : capture 1\n');
  standInCommand('amixer', 'case "$*" in "-c 0 scontrols") echo "Simple mixer control \'PCM\',0" ;;\n' +
    '"-c 1 scontrols") echo "Simple mixer control \'Speaker\',0"; echo "Simple mixer control \'Mic\',0" ;; esac\n');
});
test.afterEach(() => {
  cleanupPipeWire();
  inPlayer('sh', '-c', `rm -f ${RC}; [ ! -e ${KEPT} ] || mv ${KEPT} ${RC}`);
  if (platform) inPlayer('sh', '-c', `printf '%s' "$1" > ${PLATFORM}`, 'sh', platform); else inPlayer('rm', '-f', PLATFORM);
  restore();
});

async function pick(request: APIRequestContext, card: string) {
  const r = await request.put('/api/settings/AudioOutput?skipBackup=1', { data: card, timeout: 60_000 });
  expect(r.status(), await r.text()).toBe(200);
  return {
    defaults: inPlayer('grep', 'card', RC).split('\n').map((l) => l.trim()).filter((l) => l),
    mixer: settingInFile('AudioMixerDevice'),
    type: settingInFile('AudioCard0Type'),
  };
}

test("picking a card moves ALSA's default and the volume control to it, and a Pi's onboard card is known", async ({ request }) => {
  expect(await pick(request, 'S3')).toEqual({ defaults: ['card 1', 'card 1'], mixer: 'Speaker', type: 'unknown' });
  expect(await pick(request, 'Headphones')).toEqual({ defaults: ['card 0', 'card 0'], mixer: 'PCM', type: expect.stringMatching(/^bcm/) });
  expect(commandLog('amixer').filter((c) => c.endsWith('scontrols'))).toEqual(['-c 1 scontrols', '-c 0 scontrols']);
});
