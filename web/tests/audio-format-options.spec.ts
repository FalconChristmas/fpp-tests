import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { CARDS, callApi, cleanupAsound, fakeCards } from './fake-asound';
import { cleanupPipeWire, hwParams, standInAplay } from './pw-helpers';
import { setSettingInFile, snapshotSettings } from './settings-file';

// The Audio Output Device and Audio Sample Rate choices
// (www/api/controllers/options.php) for the sound cards a player has: every
// card tellable from the others, the rates the card really runs, and the
// value already stored still in the list, so saving the page does not
// silently change it.

test.skip(!container, 'stands in sound cards inside the run-web.sh container');

const ALIASES = '/home/fpp/media/config/audio-card-aliases.json';
let restoreSettings: () => void;
test.beforeEach(() => {
  restoreSettings = snapshotSettings();
  setSettingInFile('MediaBackend', 'gstreamer');
  inPlayer('rm', '-f', ALIASES);
});
test.afterEach(() => {
  cleanupAsound();
  cleanupPipeWire();
  restoreSettings();
});

const usb = (num: number, id: string) => ({ ...CARDS[1], num, id });

test('two cards of one name are told apart by their id, and a card that is gone asks for a choice', () => {
  setSettingInFile('AudioOutput', 'S3_1');
  fakeCards([CARDS[0], usb(1, 'S3'), usb(2, 'S3_1')]);
  expect(callApi('GetOptions_AudioOutputDevice', false)).toEqual({
    'bcm2835 Headphones': 'Headphones', 'Sound Blaster Play! 3 [S3]': 'S3', 'Sound Blaster Play! 3 [S3_1]': 'S3_1' });

  // The stored card unplugged: it stays the value until another is picked.
  setSettingInFile('AudioOutput', 'Gone');
  fakeCards([CARDS[0]]);
  expect(callApi('GetOptions_AudioOutputDevice', false)).toEqual({ 'bcm2835 Headphones': 'Headphones', '-- Select an Audio Device --': 'Gone' });
});

test('the names of a Pi\'s own audio and of the FM transmitter say what they are', () => {
  fakeCards([{ ...CARDS[0], id: 'ALSA', name: 'bcm2835 ALSA' }, { ...usb(1, 'CD002'), name: 'CD002' }]);
  const names = Object.keys(callApi('GetOptions_AudioOutputDevice', false));
  expect(names).toContain('bcm2835 ALSA (Pi Onboard Audio)');
  expect(names).toContain('CD002 (FM Transmitter)');
});

test('the sample rates are the ones the card runs, with the stored one kept if it is not', () => {
  setSettingInFile('AudioOutput', 'S3');
  fakeCards();
  standInAplay({ 'hw:S3': hwParams() }, { 'hw:S3': [48000, 96000] });
  const rates = (stored: string | undefined) => {
    setSettingInFile('AudioFormat', stored);
    return callApi('GetOptions_AudioFormat');
  };
  expect(rates('48000')).toEqual({ Default: 0, 48000: 48000, 96000: 96000 });
  expect(rates('44100')).toEqual({ Default: 0, 48000: 48000, 96000: 96000, '44100 (not supported by this card)': 44100 });
});

test('a sample rate stored as an old FPP\'s code is still the one selected', () => {
  // Codes 1-3, 4-6 and 7-9 were 44100, 48000 and 96000 at three bit depths,
  // until fppinit folds them at the first boot after the upgrade.
  setSettingInFile('AudioOutput', 'S3');
  fakeCards([]);
  for (const [code, rate] of [[1, 44100], [3, 44100], [4, 48000], [6, 48000], [7, 96000], [9, 96000]]) {
    setSettingInFile('AudioFormat', String(code));
    const plain: Record<string, number> = { Default: 0, 44100: 44100, 48000: 48000, 96000: 96000 };
    expect(callApi('GetOptions_AudioFormat'), `code ${code}`).toEqual({ ...plain, [rate]: code });
  }
});
