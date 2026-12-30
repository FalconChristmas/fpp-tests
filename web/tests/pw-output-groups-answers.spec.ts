import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container, inPlayer } from './container';
import { CONFIG, exists, readFile, writeFile } from './pw-helpers';
import { settingInFile, setSettingInFile } from './settings-file';

// The Audio Output Groups page (pipewire-audio.php) when the player answers
// 200 with "status": "ERROR": Play Click Track for a group it doesn't have,
// and a member's fader while its filter-chain isn't running.  Both answers are
// the player's own: it has no PipeWire here, so no sink takes a level.

test.skip(!container, "reads the run-web.sh container's audio groups");

const OUTPUT = `${CONFIG}/pipewire-audio-groups.json`;
const KEYS = ['MediaBackend', 'AudioBackend'];

let keys: (string | undefined)[] = [];
let saved: string | null = null;
test.beforeEach(() => {
  keys = KEYS.map(settingInFile);
  for (const k of KEYS) setSettingInFile(k, 'pipewire');
  saved = exists(OUTPUT) ? readFile(OUTPUT) : null;
  writeFile(OUTPUT, { groups: [{ id: 3, name: 'Yard', enabled: true, channels: 2, volume: 70,
    members: [{ cardId: 'S3', channels: 2, volume: 60 }] }] });
});
test.afterEach(() => {
  if (saved === null) inPlayer('rm', '-f', OUTPUT);
  else writeFile(OUTPUT, JSON.parse(saved));
  KEYS.forEach((k, i) => setSettingInFile(k, keys[i]));
});

const fader = (page: Page) => page.locator('input[type="range"][oninput*="ScheduleMemberVolume(0,0,"]');

async function open(page: Page) {
  await page.goto('/pipewire-audio.php');
  await expect(fader(page)).toBeVisible({ timeout: 15_000 });
}

test('Play Click Track says why it could not start, and does not say it is playing', async ({ page }) => {
  // Regression: 5cf99dfdb, with the one below.
  await open(page);
  // The group is gone from the player, as when it is deleted from another browser.
  writeFile(OUTPUT, { groups: [] });
  await page.locator('#sync-cal-btn-0').click();
  const play = page.locator('#sync-play-btn-0');
  await expect(play).toHaveText(/Play Click Track/);
  await play.click();
  await expect(page.locator('.modal.show')).toContainText('Could not resolve target sink for group index 0');
  await expect(play).toHaveText(/Play Click Track/);
  await expect(play).toBeEnabled();
  await expect(page.locator('.jGrowl-notification', { hasText: 'Click track playing' })).toHaveCount(0);
});

test("a fader on an output that isn't running says once when its level will count, and leaves the card's own sink alone", async ({ page }) => {
  await open(page);
  const sinks: string[] = [];
  page.on('request', (r) => { if (r.url().endsWith('/api/pipewire/audio/group/volume')) sinks.push(r.postDataJSON().sink); });
  const answers: string[] = [];
  for (const level of ['40', '30']) {
    const got = page.waitForResponse((r) => r.url().endsWith('/api/pipewire/audio/group/volume'));
    await fader(page).fill(level);
    answers.push((await (await got).json()).status);
  }
  expect(answers, 'the control: the player had no such sink').toEqual(['ERROR', 'ERROR']);
  await expect(page.locator('.jGrowl-notification', { hasText: "isn't running yet" })).toHaveCount(1);
  expect(sinks).toEqual(['fpp_fx_g3_s3', 'fpp_fx_g3_s3']);
  // The level is what Save & Apply sends.
  expect(await page.evaluate(() => (window as any).eval('audioGroups').groups[0].members[0].volume)).toBe(30);
});
