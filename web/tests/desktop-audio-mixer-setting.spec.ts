import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container, fpp11, FPP11_ONLY, inPlayer } from './container';
import { setSettingInFile, snapshotSettings } from './settings-file';

// On a Mac or a Windows computer, the Audio/Video settings offer FPP's own
// audio mixer, and "Keep Audio Output Open" once it is on: without the mixer
// there is no output of FPP's to keep open.  A device has no such mixer, and
// always offers the second one (the control).
//
// Staged as a Mac: the Windows pages need PHP on Windows.
//
// Added by: fpp 530b1bc0a.

test.skip(!container, 'sets the platform in /etc/fpp/platform inside the run-web.sh container');
test.skip(!fpp11, FPP11_ONLY);

const PLATFORM = '/etc/fpp/platform';
// config.php calls any platform its list doesn't know "Docker" while this is there.
const MARKER = '/etc/fpp/container';
const ASIDE = '/etc/fpp/container.fpp-tests';
let savedPlatform = '';
let restoreSettings: () => void;
test.beforeEach(() => {
  restoreSettings = snapshotSettings();
  savedPlatform = inPlayer('sh', '-c', `cat ${PLATFORM} 2>/dev/null || true`);
  setSettingInFile('uiLevel', '1');
  setSettingInFile('restartFlag', '0');
});
test.afterEach(() => {
  restoreSettings();
  inPlayer('sh', '-c', savedPlatform ? `printf '%s' '${savedPlatform.trim()}' > ${PLATFORM}` : `rm -f ${PLATFORM}`);
  inPlayer('sh', '-c', `if [ -e ${ASIDE} ]; then mv ${ASIDE} ${MARKER}; fi`);
});

const stored = (name: string) =>
  inPlayer('sh', '-c', `grep '^${name} ' /home/fpp/media/settings || true`).trim();

async function open(page: Page, row: string) {
  await page.goto('/settings.php#settings-av');
  await page.locator(row).waitFor({ state: 'visible', timeout: 15_000 });
}

test('a device has no mixer setting, and always offers to keep the output open', async ({ page }) => {
  await open(page, '#disableAudioVolumeSliderRow');
  await expect(page.locator('#DesktopAudioMixer')).toHaveCount(0);
  await expect(page.locator('#PipeWireKeepOutputOpenRow')).toBeVisible();
});

test('a Mac: the mixer is off until chosen, and brings Keep Audio Output Open', async ({ page }) => {
  inPlayer('sh', '-c', `printf MacOS > ${PLATFORM} && mv ${MARKER} ${ASIDE}`);
  await open(page, '#DesktopAudioMixerRow');
  const mixer = page.locator('#DesktopAudioMixer');
  const keep = page.locator('#PipeWireKeepOutputOpenRow');
  await expect(mixer).toBeVisible();
  await expect(mixer).not.toBeChecked();
  await expect(keep).toBeHidden();

  await mixer.check();
  await expect(keep).toBeVisible();
  await expect.poll(() => stored('DesktopAudioMixer')).toBe('DesktopAudioMixer = "1"');
  // fppd reads it when it starts, so the page asks for a restart.
  await expect.poll(() => stored('restartFlag')).toBe('restartFlag = "2"');

  await open(page, '#DesktopAudioMixerRow');
  await expect(mixer).toBeChecked();
  await expect(keep).toBeVisible();

  await mixer.uncheck();
  await expect(keep).toBeHidden();
  await expect.poll(() => stored('DesktopAudioMixer')).toBe('DesktopAudioMixer = "0"');
});
