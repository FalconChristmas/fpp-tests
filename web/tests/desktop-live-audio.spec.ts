import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container, fpp11, FPP11_ONLY, inPlayer } from './container';
import { setSettingInFile, snapshotSettings } from './settings-file';
import { CONFIG, exists, readFile, writeFile } from './pw-helpers';

// On a Mac or a Windows computer FPP's own mixer also plays microphones and
// line inputs, and sends and receives Opus RTP and VBAN streams, set up on the
// pages PipeWire's have.  They say nothing of PipeWire there, and saving is all
// it takes.
//
// Staged as a Mac.  The player's fppd is a Linux one, with no such mixer, so
// what it would say about the inputs and streams is given to the pages here.
//
// Added by: fpp ef3c4d253.

test.skip(!container, 'sets the platform in /etc/fpp/platform inside the run-web.sh container');
test.skip(!fpp11, FPP11_ONLY);

const PLATFORM = '/etc/fpp/platform';
// config.php calls any platform its list doesn't know "Docker" while this is there.
const MARKER = '/etc/fpp/container';
const ASIDE = '/etc/fpp/container.fpp-tests';
const VBAN = `${CONFIG}/pipewire-vban-instances.json`;
const OPUS = `${CONFIG}/pipewire-opus-rtp-instances.json`;
const INPUTS = `${CONFIG}/pipewire-input-groups.json`;
const GROUPS = `${CONFIG}/pipewire-audio-groups.json`;
const FILES = [VBAN, OPUS, INPUTS, GROUPS];
const MIC = 'BuiltInMicrophoneDevice';
let savedPlatform = '';
let saved: Record<string, string | undefined> = {};
let restoreSettings: () => void;

test.beforeEach(async ({ page }) => {
  restoreSettings = snapshotSettings();
  savedPlatform = inPlayer('sh', '-c', `cat ${PLATFORM} 2>/dev/null || true`);
  saved = Object.fromEntries(FILES.map((f) => [f, exists(f) ? readFile(f) : undefined]));
  inPlayer('rm', '-f', ...FILES);
  setSettingInFile('DesktopAudioMixer', '1');
  inPlayer('sh', '-c', `printf MacOS > ${PLATFORM} && mv ${MARKER} ${ASIDE}`);
  // The appliance's `ip`, which a Mac hasn't, isn't there to ask here either.
  for (const kind of ['vban', 'opusrtp']) {
    await page.route(`**/api/pipewire/${kind}/interfaces`, (r) => r.fulfill({ json: ['en0'] }));
  }
  await page.route('**/api/fppd/audio/groups', (r) => r.fulfill({ json: { playing: [] } }));
  await page.route('**/api/pipewire/audio/sources', (r) => r.fulfill({ json: [
    { cardId: MIC, name: MIC, nick: 'Built-in <b>Mic</b>', description: 'Built-in <b>Mic</b>', channels: 2, state: 'idle' },
  ] }));
});
test.afterEach(() => {
  restoreSettings();
  inPlayer('sh', '-c', savedPlatform ? `printf '%s' '${savedPlatform.trim()}' > ${PLATFORM}` : `rm -f ${PLATFORM}`);
  inPlayer('sh', '-c', `if [ -e ${ASIDE} ]; then mv ${ASIDE} ${MARKER}; fi`);
  for (const f of FILES) {
    const was = saved[f];
    if (was === undefined) inPlayer('rm', '-f', f);
    else writeFile(f, was);
  }
});

// All a person can read on the page: its text, the tips and the titles.
const words = (page: Page) => page.evaluate(() => [
  document.querySelector<HTMLElement>('.mainContainer')!.innerText,
  ...[...document.querySelectorAll('.mainContainer [title], .mainContainer [data-bs-original-title]')]
    .map((e) => e.getAttribute('title') || e.getAttribute('data-bs-original-title')),
].join('\n'));
// The page's look at what is playing once an apply has been answered.  Ended
// before it, a test would take away the answer the page is asking for.
function lookAfterApply(page: Page) {
  let answered = false;
  page.on('response', (r) => { answered ||= r.url().endsWith('/api/pipewire/audio/input-groups/apply'); });
  return page.waitForResponse((r) => answered && r.url().endsWith('/api/fppd/audio/groups'));
}

// Saves, and waits for `apply` to be answered: after the test has taken the
// Mac away, it would restart the player's PipeWire and fppd, as on a device.
async function saveAndApply(page: Page, apply: string) {
  const applied = page.waitForResponse(`**/api/pipewire/${apply}`);
  await page.getByRole('button', { name: /Save & Apply/ }).first().click();
  expect((await applied).ok()).toBe(true);
}
const load = (file: string) => (exists(file) ? JSON.parse(readFile(file)) : undefined);

test('a Mac: a VBAN stream is made and saved, with nothing said of PipeWire', async ({ page }) => {
  await page.route('**/api/pipewire/vban/status', (r) => r.fulfill({ json: { active: true, instances: [{ id: 1, name: 'x', mode: 'both', enabled: true,
    directions: [
      { direction: 'recv', nodeName: 'vban_x_recv', present: true, state: 'running', detail: '' },
      { direction: 'send', nodeName: 'vban_x_send', present: false, state: '', detail: 'Sends while something plays in its Audio Output Group' }] }] } }));
  await page.goto('/vban-config.php');
  await page.getByRole('button', { name: /Add|Create/ }).first().click();
  await page.locator('select[onchange*="\'mode\'"]').selectOption('both');
  await page.locator('input[onchange*="\'destIP\'"]').fill('192.0.2.7');
  await page.locator('input[onchange*="\'destIP\'"]').blur();
  await saveAndApply(page, 'vban/apply');
  await expect.poll(() => load(VBAN)?.instances?.[0]).toMatchObject({ mode: 'both', destIP: '192.0.2.7' });
  await expect(page.getByText('1 VBAN stream')).toBeVisible();
  expect(await words(page)).not.toMatch(/PipeWire|vban_x|sink/i);
});

test('a Mac: an Opus stream is made and saved, with nothing said of PipeWire', async ({ page }) => {
  await page.route('**/api/pipewire/opusrtp/status', (r) => r.fulfill({ json: { active: true, pipelines: [{ instanceId: 1, name: 'x', mode: 'send', running: false, waitingForSource: true, note: 'Sends while something plays in its Audio Output Group' }] } }));
  await page.goto('/opus-rtp-config.php');
  await page.getByRole('button', { name: /Create First Instance/ }).click();
  await page.locator('input[onchange*="\'destIP\'"]').fill('192.0.2.8');
  await page.locator('input[onchange*="\'destIP\'"]').blur();
  await expect(page.locator('.instance-card')).toContainText('it sends what that group plays');
  expect(await words(page)).not.toMatch(/PipeWire|opusrtp_|sink/i);
  await saveAndApply(page, 'opusrtp/apply');
  await expect.poll(() => load(OPUS)?.instances?.[0]).toMatchObject({ mode: 'send', destIP: '192.0.2.8' });
});

test('a Mac: a microphone and streams go into an input group', async ({ page }) => {
  writeFile(VBAN, JSON.stringify({ instances: [{ id: 3, name: 'Desk', enabled: true, mode: 'receive', channels: 2 }] }));
  writeFile(OPUS, JSON.stringify({ instances: [{ id: 5, name: 'Yard', enabled: true, mode: 'both', channels: 2 }] }));
  await page.goto('/pipewire-input-mixing.php');
  await page.getByRole('button', { name: 'Add Input Group' }).first().click();
  const add = page.getByRole('button', { name: /Add Source/ });
  for (let i = 0; i < 3; i++) await add.first().click();
  const row = (i: number) => page.locator('select[onchange*="\'type\'"]').nth(i).locator('xpath=ancestor::tr');
  const type = (i: number) => row(i).locator('select').first();
  await expect(type(1).locator('option')).toHaveText(['fppd Stream', 'Microphone / Line In', 'Opus RTP Receive', 'VBAN Receive']);
  await type(1).selectOption('capture');
  await row(1).locator('select').nth(1).selectOption(MIC);
  await expect(row(1).locator('select').nth(1).locator('option:checked')).toHaveText('Built-in <b>Mic</b>');
  await type(2).selectOption('opus_rtp_receive');
  await row(2).locator('select').nth(1).selectOption('5');
  await type(3).selectOption('vban_receive');
  await row(3).locator('select').nth(1).selectOption('3');
  await expect(row(1)).not.toContainText(/undefined|Hz/);
  const looked = lookAfterApply(page);
  await saveAndApply(page, 'audio/input-groups/apply');
  await looked;
  await expect.poll(() => load(INPUTS)?.inputGroups?.[0]?.members?.length).toBe(4);
  const members = load(INPUTS).inputGroups[0].members;
  expect(members[1]).toMatchObject({ type: 'capture', cardId: MIC });
  expect([members[2].type, Number(members[2].instanceId), members[3].type, Number(members[3].instanceId)])
    .toEqual(['opus_rtp_receive', 5, 'vban_receive', 3]);
});

test('a Mac: a stream it sends is offered to an output group like a card', async ({ page }) => {
  await page.route('**/api/pipewire/audio/cards', (r) => r.fulfill({ json: [
    { cardId: 'BuiltInSpeakerDevice', cardName: 'Speakers', channels: 2, isDefault: true },
    { cardId: 'vban_1', cardName: 'Desk (VBAN Send)', channels: 2, isNetwork: true },
  ] }));
  await page.goto('/pipewire-audio.php');
  await page.getByRole('button', { name: 'Create First Group' }).click();
  await page.getByRole('button', { name: 'Add Sound Card' }).click();
  await page.locator('tr[data-member] td').nth(1).locator('select').selectOption('vban_1');
  await page.getByRole('button', { name: /Save & Apply/ }).first().click();
  await expect.poll(() => load(GROUPS)?.groups?.[0]?.members?.[0]?.cardId).toBe('vban_1');
});

test('a Mac: the stream pages ask for the mixer, and settings have their buttons once it is on', async ({ page }) => {
  setSettingInFile('DesktopAudioMixer', '0');
  for (const url of ['/vban-config.php', '/opus-rtp-config.php']) {
    await page.goto(url);
    await expect(page.getByText('FPP Audio Mixer Required')).toBeVisible();
    await expect(page.locator('#instancesContainer')).toHaveCount(0);
  }
  await page.goto('/settings.php#settings-av');
  await page.locator('#DesktopAudioMixerRow').waitFor({ state: 'visible', timeout: 15_000 });
  const buttons = [/Configure Opus RTP Streams/, /Configure VBAN Streams/].map((name) => page.getByRole('button', { name }));
  for (const b of buttons) await expect(b).toBeHidden();
  await page.locator('#DesktopAudioMixer').check();
  for (const b of buttons) await expect(b).toBeVisible();
  await buttons[1].click();
  await expect(page.locator('.modal.show iframe')).toHaveAttribute('src', /vban-config\.php\?modal=1/);
});
