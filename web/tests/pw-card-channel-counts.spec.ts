import { test, expect } from './fixtures';
import { container } from './container';
import { cleanupPipeWire, fakeSoundCards, writeFile } from './pw-helpers';
import { callPhpWithEnv, cleanupAsound } from './fake-asound';

// How many speakers a card can be given in an audio group
// (DetectAlsaCardMaxChannels()), from what the kernel says of the card.

test.skip(!container, 'fakes /proc/asound inside the run-web.sh container');
test.afterEach(() => { cleanupPipeWire(); cleanupAsound(); });

test('a card open in surround, or an HDMI codec with more channels, is offered them, up to 7.1', () => {
  const ASOUND = '/tmp/fpp-tests-fakeasound';
  fakeSoundCards(['Idle', 'Open', 'HDMI', 'Studio', 'Mono'].map((id) => ({ id })));
  writeFile(`${ASOUND}/card0/pcm0p/sub0/hw_params`, 'closed\n');
  writeFile(`${ASOUND}/card1/pcm0p/sub0/hw_params`, 'access: MMAP_INTERLEAVED\nformat: S16_LE\nchannels: 6\nrate: 48000 (48000/1)\n');
  writeFile(`${ASOUND}/card2/codec#0`, 'Codec: Generic HDMI\n  Max Channels: 8\n');
  writeFile(`${ASOUND}/card3/pcm0p/sub0/hw_params`, 'channels: 24\n');
  writeFile(`${ASOUND}/card4/pcm0p/sub0/hw_params`, 'channels: 1\n');
  const count = (n: number) => callPhpWithEnv(['LD_PRELOAD=/tmp/fpp-tests-fakeasound.so'], 'DetectAlsaCardMaxChannels', n, '', false);
  expect([0, 1, 2, 3, 4].map(count)).toEqual([2, 6, 8, 8, 2]);
});
