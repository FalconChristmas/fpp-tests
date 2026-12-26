import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container, fpp11, FPP11_ONLY, inPlayer } from './container';
import { setSettingInFile, snapshotSettings } from './settings-file';
import { CONFIG, exists, readFile, writeFile } from './pw-helpers';

// On a Mac or a Windows computer FPP's own mixer plays the Audio Output
// Groups.  The page is the one PipeWire's groups have, without what only
// PipeWire has, and saving is all it takes: fppd loads the file by itself.
//
// Staged as a Mac.  The player's fppd is a Linux one, with no such mixer, so
// what it would say about the sound cards is given to the page here.
//
// Added by: fpp cdf6e749a.

test.skip(!container, 'sets the platform in /etc/fpp/platform inside the run-web.sh container');
test.skip(!fpp11, FPP11_ONLY);

const PLATFORM = '/etc/fpp/platform';
// config.php calls any platform its list doesn't know "Docker" while this is there.
const MARKER = '/etc/fpp/container';
const ASIDE = '/etc/fpp/container.fpp-tests';
const GROUPS = `${CONFIG}/pipewire-audio-groups.json`;
const SPEAKERS = 'BuiltInSpeakerDevice';
const USB = 'AppleUSBAudioEngine:Maker:Card:1:2,1';
let savedPlatform = '';
let savedGroups: string | undefined;
let restoreSettings: () => void;

test.beforeEach(() => {
  restoreSettings = snapshotSettings();
  savedPlatform = inPlayer('sh', '-c', `cat ${PLATFORM} 2>/dev/null || true`);
  savedGroups = exists(GROUPS) ? readFile(GROUPS) : undefined;
  inPlayer('rm', '-f', GROUPS);
  setSettingInFile('DesktopAudioMixer', '1');
});
test.afterEach(() => {
  restoreSettings();
  inPlayer('sh', '-c', savedPlatform ? `printf '%s' '${savedPlatform.trim()}' > ${PLATFORM}` : `rm -f ${PLATFORM}`);
  inPlayer('sh', '-c', `if [ -e ${ASIDE} ]; then mv ${ASIDE} ${MARKER}; fi`);
  if (savedGroups === undefined) inPlayer('rm', '-f', GROUPS);
  else writeFile(GROUPS, savedGroups);
});

const asMac = () => inPlayer('sh', '-c', `printf MacOS > ${PLATFORM} && mv ${MARKER} ${ASIDE}`);

// The page's requests that reach fppd; what it posts is kept.
async function standInFppd(page: Page) {
  const posts: { path: string; body: any }[] = [];
  await page.route('**/api/pipewire/audio/cards', (r) => r.fulfill({ json: [
    { cardId: SPEAKERS, cardName: 'MacBook Speakers', channels: 2, isDefault: true },
    { cardId: USB, cardName: 'USB <b>Card</b>', channels: 2, isDefault: false },
  ] }));
  await page.route('**/api/fppd/audio/groups', (r) => r.fulfill({ json: { playing: [{ cardId: SPEAKERS, cardName: 'MacBook Speakers' }] } }));
  for (const path of ['delay/update', 'eq/update', 'groups/apply', 'sync/start', 'sync/stop']) {
    await page.route(`**/api/pipewire/audio/${path}`, (r) => {
      posts.push({ path, body: JSON.parse(r.request().postData() || 'null') });
      return r.fulfill({ json: { status: 'OK' } });
    });
  }
  return posts;
}

test('a Mac: groups of sound cards are made, changed while they play, and saved', async ({ page }) => {
  asMac();
  const posts = await standInFppd(page);
  await page.goto('/pipewire-audio.php');
  await expect(page.locator('#pwStatus')).toContainText('Playing on MacBook Speakers', { timeout: 15_000 });
  await page.getByRole('button', { name: 'Create First Group' }).click();
  await page.getByRole('button', { name: 'Add Sound Card' }).click();
  await page.getByRole('button', { name: 'Add Sound Card' }).click();

  const table = page.locator('.member-table');
  await expect(table.locator('thead th')).toHaveText(['#', /Sound Card/, /Channel Mapping/, /Volume/, /Delay/, '']);
  await expect(page.locator('.group-card')).not.toContainText(/Combine Sink|Latency Compensation|Channels Group Accepts/);
  const rows = table.locator('tr[data-member]');
  await expect(rows.first().locator('td')).toHaveCount(6);
  await rows.nth(0).locator('td').nth(1).locator('select').selectOption(SPEAKERS);
  await rows.nth(1).locator('td').nth(1).locator('select').selectOption(USB);

  // The delay is heard while it is being set, by the id the card keeps.
  await rows.nth(1).locator('input[type=number]').fill('25');
  await expect.poll(() => posts.filter((p) => p.path === 'delay/update').at(-1)?.body)
    .toMatchObject({ groupId: 1, cardId: USB, delayMs: 25 });

  // One button, and nothing to restart.
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: /Save & Apply/ }).first().click();
  await expect.poll(() => (exists(GROUPS) ? JSON.parse(readFile(GROUPS)).groups?.[0]?.members?.length : 0)).toBe(2);
  const group = JSON.parse(readFile(GROUPS)).groups[0];
  expect(group.enabled).toBe(true);
  expect(group.members.map((m: any) => [m.cardId, m.delayMs])).toEqual([[SPEAKERS, 0], [USB, 25]]);
  await expect(page.locator('.modal.show')).toHaveCount(0);
  expect(posts.filter((p) => p.path === 'groups/apply')).toEqual([]);

  // What it is called is text, wherever it is shown.
  await page.reload();
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(1).locator('td').nth(1).locator('option:checked')).toContainText('USB <b>Card</b>');
});

test('a Mac: a volume set from the mixer is saved to its card, with no PipeWire to tell', async ({ request }) => {
  asMac();
  writeFile(GROUPS, JSON.stringify({ groups: [{ id: 3, name: 'House', enabled: true, volume: 100, members: [{ cardId: USB, volume: 100 }] }] }));
  const set = async (sink: string, volume: number) =>
    (await request.post('/api/pipewire/audio/group/volume', { data: { sink, volume } })).json();
  expect(await set('fpp_fx_g3_' + USB.toLowerCase().replace(/[^a-z0-9_]/g, '_'), 40)).toMatchObject({ status: 'OK' });
  expect(await set('fpp_group_house', 70)).toMatchObject({ status: 'OK' });
  const group = JSON.parse(readFile(GROUPS)).groups[0];
  expect([group.volume, group.members[0].volume]).toEqual([70, 40]);
});

test('a Mac: without the mixer the page says to turn it on, and settings show no button for it', async ({ page }) => {
  asMac();
  setSettingInFile('DesktopAudioMixer', '0');
  await standInFppd(page);
  await page.goto('/pipewire-audio.php');
  await expect(page.getByText('FPP Audio Mixer Required')).toBeVisible();
  await expect(page.locator('#groupsContainer')).toHaveCount(0);

  await page.goto('/settings.php#settings-av');
  await page.locator('#DesktopAudioMixerRow').waitFor({ state: 'visible', timeout: 15_000 });
  const button = page.getByRole('button', { name: 'Configure Output Audio Groups' });
  await expect(button).toBeHidden();
  await page.locator('#DesktopAudioMixer').check();
  await expect(button).toBeVisible();
  await button.click();
  await expect(page.locator('.modal.show iframe')).toHaveAttribute('src', /pipewire-audio\.php\?modal=1/);
});

test('a device: the page keeps what PipeWire has', async ({ page }) => {
  setSettingInFile('MediaBackend', 'pipewire');
  setSettingInFile('AudioBackend', 'pipewire');
  await standInFppd(page);
  await page.goto('/pipewire-audio.php');
  await page.getByRole('button', { name: 'Create First Group' }).click();
  await page.getByRole('button', { name: 'Add Sound Card' }).click();
  await expect(page.locator('.member-table thead th')).toHaveCount(9);
  await expect(page.locator('.member-table tr[data-member] td')).toHaveCount(9);
  await expect(page.locator('.group-card')).toContainText('Combine Sink: fpp_group_audio_group_1');
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toHaveCount(2);
});
