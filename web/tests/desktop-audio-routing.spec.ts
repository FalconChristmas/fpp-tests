import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container, fpp11, FPP11_ONLY, inPlayer } from './container';
import { setSettingInFile, snapshotSettings } from './settings-file';
import { CONFIG, exists, readFile, writeFile } from './pw-helpers';

// On a Mac or a Windows computer FPP's own mixer also has the input groups, the
// routing matrix and its presets.  Everything is in the file the API saves,
// which fppd loads at once: nothing is applied, and nothing restarts.
//
// Staged as a Mac; the player's fppd is a Linux one, with no such mixer.
//
// Added by: fpp b45ff005b.

test.skip(!container, 'sets the platform in /etc/fpp/platform inside the run-web.sh container');
test.skip(!fpp11, FPP11_ONLY);

const PLATFORM = '/etc/fpp/platform';
const MARKER = '/etc/fpp/container';
const ASIDE = '/etc/fpp/container.fpp-tests';
const OUTPUTS = `${CONFIG}/pipewire-audio-groups.json`;
const INPUTS = `${CONFIG}/pipewire-input-groups.json`;
const PRESETS = `${CONFIG}/routing-presets`;
const PRESETS_ASIDE = `${PRESETS}.fpp-tests`;
const FILES = [OUTPUTS, INPUTS];
let savedPlatform = '';
let saved: (string | undefined)[] = [];
let restoreSettings: () => void;

const stream = (n: number, volume = 100) => ({ type: 'fppd_stream', sourceId: `fppd_stream_${n}`, name: `S${n}`, volume, mute: false });
const inputs = () => JSON.parse(readFile(INPUTS)).inputGroups;

test.beforeEach(() => {
  restoreSettings = snapshotSettings();
  savedPlatform = inPlayer('sh', '-c', `cat ${PLATFORM} 2>/dev/null || true`);
  saved = FILES.map((f) => (exists(f) ? readFile(f) : undefined));
  inPlayer('rm', '-f', ...FILES);
  inPlayer('sh', '-c', `if [ -e ${PRESETS} ]; then mv ${PRESETS} ${PRESETS_ASIDE}; fi`);
  setSettingInFile('DesktopAudioMixer', '1');
  writeFile(OUTPUTS, JSON.stringify({ groups: [
    { id: 1, name: 'House', enabled: true, volume: 100, members: [{ cardId: 'a', volume: 100 }] },
    { id: 2, name: 'Yard', enabled: true, volume: 100, members: [{ cardId: 'b', volume: 100 }] },
  ] }));
});
test.afterEach(() => {
  restoreSettings();
  inPlayer('sh', '-c', savedPlatform ? `printf '%s' '${savedPlatform.trim()}' > ${PLATFORM}` : `rm -f ${PLATFORM}`);
  inPlayer('sh', '-c', `if [ -e ${ASIDE} ]; then mv ${ASIDE} ${MARKER}; fi`);
  inPlayer('sh', '-c', `rm -rf ${PRESETS}; if [ -e ${PRESETS_ASIDE} ]; then mv ${PRESETS_ASIDE} ${PRESETS}; fi`);
  FILES.forEach((f, i) => (saved[i] === undefined ? inPlayer('rm', '-f', f) : writeFile(f, saved[i]!)));
});

const asMac = () => inPlayer('sh', '-c', `printf MacOS > ${PLATFORM} && mv ${MARKER} ${ASIDE}`);

async function standInFppd(page: Page) {
  await page.route('**/api/fppd/audio/groups', (r) => r.fulfill({ json: { playing: [{ cardId: 'a', cardName: 'Speakers' }] } }));
}

// The page's look at what is playing once an apply has been answered.  Ended
// before it, a test would take away the answer the page is asking for.
function lookAfterApply(page: Page) {
  let answered = false;
  page.on('response', (r) => { answered ||= r.url().endsWith('/api/pipewire/audio/input-groups/apply'); });
  return page.waitForResponse((r) => answered && r.url().endsWith('/api/fppd/audio/groups'));
}

test('a Mac: input groups take FPP\'s streams, and nothing a computer cannot mix', async ({ page }) => {
  asMac();
  await standInFppd(page);
  const asked: string[] = [];
  page.on('request', (r) => asked.push(new URL(r.url()).pathname));
  await page.goto('/pipewire-input-mixing.php');
  await expect(page.locator('#pwStatus')).toContainText('Playing on Speakers', { timeout: 15_000 });
  await expect(page.locator('#pageContent, .pageContent').first()).not.toContainText(/ALSA|AES67/);
  await page.getByRole('button', { name: /Create First|Add Input Group/ }).first().click();
  await page.getByRole('button', { name: /Add Source/ }).first().click();
  // The second source is the next stream; the other kinds are those the mixer has.
  const kinds = page.locator('select').filter({ has: page.locator('option[value="fppd_stream"]') });
  await expect(kinds).toHaveCount(2);
  await expect(kinds.last().locator('option')).toHaveCount(4);
  await page.getByLabel('House').first().check();
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0);
  // Waited for: answered after the test has taken the Mac away, it would
  // restart the player's PipeWire and fppd, as on a device.
  const applied = page.waitForResponse('**/api/pipewire/audio/input-groups/apply');
  const looked = lookAfterApply(page);
  await page.getByRole('button', { name: /Save & Apply/ }).first().click();
  expect((await applied).ok()).toBe(true);
  await looked;
  await expect.poll(() => (exists(INPUTS) ? inputs()[0]?.members?.map((m: any) => m.sourceId) : [])).toEqual(['fppd_stream_1', 'fppd_stream_2']);
  expect(inputs()[0].outputs).toEqual([1]);
  expect(asked.filter((p) => /aes67|video|plugin/.test(p))).toEqual([]);
});

test('a Mac: the matrix is saved, and a preset brings it back', async ({ page }) => {
  asMac();
  await standInFppd(page);
  writeFile(INPUTS, JSON.stringify({ inputGroups: [
    { id: 1, name: 'Music', enabled: true, channels: 2, volume: 100, members: [stream(1)], outputs: [1] },
    { id: 2, name: 'Talk', enabled: true, channels: 2, volume: 100, members: [stream(2)], outputs: [2] },
  ] }));
  const dialogs: string[] = [];
  page.on('dialog', (d) => { dialogs.push(d.message()); return d.accept(); });
  await page.goto('/pipewire-routing-matrix.php');
  const cell = (ig: number, og: number) => page.locator(`td[data-ig="${ig}"][data-og="${og}"]`);
  await expect(cell(1, 1).locator('input[type=checkbox]')).toBeChecked({ timeout: 15_000 });
  await page.locator('#presetName').fill('Before');
  await page.locator('.presets-section').getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('#presetList')).toContainText('Before');

  await cell(1, 2).locator('input[type=checkbox]').check();
  await cell(1, 2).locator('input[type=range]').fill('40');
  await page.getByRole('button', { name: /Save & Apply/ }).click();
  await expect.poll(() => inputs()[0].outputs).toEqual([1, 2]);
  await expect.poll(() => inputs()[0].routing?.['2']?.volume).toBe(40);

  await page.locator('#presetList').getByRole('button', { name: 'Load' }).click();
  await expect.poll(() => inputs()[0].outputs).toEqual([1]);
  await expect(cell(1, 2).locator('input[type=checkbox]')).not.toBeChecked();
  expect(dialogs).toHaveLength(1);
});

test('a Mac: levels, EQ and presets set through the API are saved, with no PipeWire to tell', async ({ request }) => {
  asMac();
  writeFile(INPUTS, JSON.stringify({ inputGroups: [
    { id: 1, name: 'Music', enabled: true, channels: 2, volume: 100, members: [stream(1), stream(2)], outputs: [1, 2] },
  ] }));
  const post = async (path: string, data: any) => {
    const r = await request.post('/api/pipewire/audio/' + path, { data });
    expect(r.status(), path).toBe(200);
    return r.json();
  };
  const ok = { status: 'OK' };
  expect(await post('routing/presets', { name: 'Loud' })).toMatchObject(ok);
  expect(await post('input-groups/volume', { groupId: 1, memberIndex: 1, volume: 25 })).toMatchObject(ok);
  expect(await post('routing/volume', { inputGroupId: 1, outputGroupId: 2, volume: 30 })).toMatchObject(ok);
  expect(await post('input-groups/effects', { groupId: 1, effects: { eq: { enabled: true, bands: [{ type: 'bq_peaking', freq: 100, gain: 0, q: 1 }] } } }))
    .toMatchObject({ ...ok, needsApply: false });
  expect(await post('input-groups/eq/update', { groupId: 1, band: 0, gain: -6 })).toMatchObject(ok);
  expect(await post('input-groups/apply', {})).toMatchObject({ ...ok, restartRequired: false });
  let g = inputs()[0];
  expect([g.members[1].volume, g.routing['2'].volume, g.effects.eq.bands[0].gain]).toEqual([25, 30, -6]);
  expect(await post('routing/presets/live-apply', { name: 'Loud' })).toMatchObject({ ...ok, liveApplied: true, restarted: false });
  g = inputs()[0];
  expect(g.routing?.['2']?.volume ?? 100).toBe(100);
  expect(g.effects?.eq?.enabled ?? false).toBe(false);
});

test('a Mac: without the mixer both pages say to turn it on, and settings offer them once it is', async ({ page }) => {
  asMac();
  setSettingInFile('DesktopAudioMixer', '0');
  await standInFppd(page);
  for (const path of ['/pipewire-input-mixing.php', '/pipewire-routing-matrix.php']) {
    await page.goto(path);
    await expect(page.getByText('FPP Audio Mixer Required')).toBeVisible();
  }
  await page.goto('/settings.php#settings-av');
  await page.locator('#DesktopAudioMixerRow').waitFor({ state: 'visible', timeout: 15_000 });
  const names = ['Configure Input Mixing', 'Configure Routing Matrix'];
  for (const name of names) await expect(page.getByRole('button', { name })).toBeHidden();
  await page.locator('#DesktopAudioMixer').check();
  for (const name of names) await expect(page.getByRole('button', { name })).toBeVisible();
});

test('a device: the pages keep what PipeWire has', async ({ page }) => {
  setSettingInFile('MediaBackend', 'pipewire');
  setSettingInFile('AudioBackend', 'pipewire');
  await page.goto('/pipewire-input-mixing.php');
  await expect(page.getByRole('button', { name: 'Refresh Sources' })).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: /Create First|Add Input Group/ }).first().click();
  await expect(page.locator('select').filter({ has: page.locator('option[value="fppd_stream"]') }).locator('option')).toHaveCount(6);
});
