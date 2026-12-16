import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container, inPlayer } from './container';
import { CONFIG, exists, readFile, writeFile } from './pw-helpers';
import { settingInFile, setSettingInFile } from './settings-file';

// Regression: 5a4cc7e79 (#3268 follow-up).  A level set live whose config file
// could not be written answered "OK", so it was lost at the next restart
// without a word.  The level setters now answer 200 with "saved": false,
// status "warning" if it was set live or "ERROR" if nothing took, and a Save
// that wrote nothing answers 500 {"status":"ERROR","saved":false}
// (www/api/controllers/pipewire.php pw_not_saved_warning/_response).  The
// Output Groups, Routing Matrix and Audio Input Mixing pages ignored the
// answer, so they now show it in a notice; the answers they already had (the
// node isn't running yet, so the level applies at the next Apply) still show
// nothing.
//
// The server's answers are served here: php-fpm runs as root in the
// run-web.sh container, and it has no capability to make a file it can't
// write, so a real failed save can't be staged.

test.skip(!container, "reads the run-web.sh container's audio and input groups");

const INPUT = `${CONFIG}/pipewire-input-groups.json`, OUTPUT = `${CONFIG}/pipewire-audio-groups.json`;
const KEYS = ['MediaBackend', 'AudioBackend'];
const notSaved = (file: string) => ({
  status: 'warning', saved: false,
  message: `Set, but ${file} could not be saved, so it won't survive a restart; see the PHP error log`,
});
const NOT_SAVED = notSaved('pipewire-input-groups.json');
const SAVE_FAILED = { status: 'ERROR', saved: false, message: 'pipewire-input-groups.json could not be saved; see the PHP error log' };

let keys: (string | undefined)[] = [];
let saved: (string | null)[] = [];
test.beforeEach(() => {
  keys = KEYS.map(settingInFile);
  for (const k of KEYS) setSettingInFile(k, 'pipewire');
  saved = [INPUT, OUTPUT].map((f) => (exists(f) ? readFile(f) : null));
  writeFile(INPUT, { inputGroups: [{ id: 1, name: 'Stage', enabled: true, channels: 2, outputs: [3],
    routing: { '3': { volume: 80, mute: false } },
    members: [{ type: 'capture', cardId: 'hw:7', name: 'Mic', volume: 60, mute: false }] }] });
  writeFile(OUTPUT, { groups: [{ id: 3, name: 'Yard', enabled: true, channels: 2, volume: 70, members: [] }] });
});
test.afterEach(() => {
  [INPUT, OUTPUT].forEach((f, i) => {
    const was = saved[i];
    if (was === null) inPlayer('rm', '-f', f);
    else inPlayer('sh', '-c', `echo '${Buffer.from(was).toString('base64')}' | base64 -d > '${f}'`);
  });
  KEYS.forEach((k, i) => setSettingInFile(k, keys[i]));
});

// Every notice the page raises from here on, in order: an exact list, so one
// that shouldn't be there is caught however briefly it is on screen.
async function recordNotices(page: Page) {
  await page.evaluate(() => {
    const w = window as any;
    const shown: string[] = (w.__notices = []);
    const real = w.$.jGrowl;
    w.$.jGrowl = Object.assign(function (this: unknown, msg: unknown, ...rest: unknown[]) {
      shown.push(String(msg));
      return real.call(this, msg, ...rest);
    }, real);
  });
}
const notices = (page: Page) => expect.poll(() => page.evaluate(() => (window as any).__notices));

// Does `act`, with the page's call to `path` answered with `answer`, and waits
// for the page to have had the answer.
async function answered(page: Page, path: string, answer: { status?: number; json: unknown }, act: () => Promise<void>) {
  // The newest route wins, so each call gets this answer.
  await page.route((u) => u.pathname.endsWith(path), (r) => r.fulfill(answer));
  const got = page.waitForResponse((r) => new URL(r.url()).pathname.endsWith(path));
  await act();
  await got;
}

test.describe('Routing Matrix', () => {
  async function open(page: Page) {
    await page.route((u) => u.pathname.endsWith('/api/pipewire/audio/routing'), (r) => r.request().method() !== 'GET' ? r.fallback() : r.fulfill({ json: {
      outputGroups: [{ id: 3, name: 'Yard', enabled: true }],
      matrix: [{ inputGroupId: 1, inputGroupName: 'Stage', hasEffects: false, paths: [{ outputGroupId: 3, connected: true, volume: 80, mute: false }] }],
    } }));
    await page.goto('/pipewire-routing-matrix.php');
    await expect(page.locator('.routing-cell .volume-slider')).toBeVisible({ timeout: 15_000 });
    await recordNotices(page);
  }
  const slider = (page: Page) => page.locator('.routing-cell .volume-slider');
  const path = '/api/pipewire/audio/routing/volume';

  test('a route level set live but not saved says so; one that waits for Apply says nothing, as before', async ({ page }) => {
    await open(page);
    await answered(page, path, { json: { status: 'warning', message: 'Volume saved but real-time update may need Apply', volume: 40 } },
      () => slider(page).fill('40'));
    await answered(page, path, { json: { ...NOT_SAVED, volume: 30 } }, () => slider(page).fill('30'));
    await notices(page).toEqual([NOT_SAVED.message]);
  });

  test('a route level neither set nor saved says so', async ({ page }) => {
    await open(page);
    const neither = { ...NOT_SAVED, status: 'ERROR', message: 'Not set live, and pipewire-input-groups.json could not be saved, so it won\'t survive a restart; see the PHP error log' };
    await answered(page, path, { json: { ...neither, volume: 30 } }, () => slider(page).fill('30'));
    await notices(page).toEqual([neither.message]);
  });

  test('an EQ change that could not be saved says so', async ({ page }) => {
    await open(page);
    await answered(page, '/api/pipewire/audio/input-groups/effects', { status: 500, json: SAVE_FAILED },
      () => page.locator('#effectsSection input[onchange^="ToggleEffects"]').check());
    await notices(page).toEqual([SAVE_FAILED.message]);
  });
});

test.describe('Audio Input Mixing', () => {
  async function open(page: Page) {
    await page.route('**/api/pipewire/audio/sources', (r) => r.fulfill({ json: [] }));
    await page.route('**/api/pipewire/audio/groups', (r) => r.fulfill({ json: { groups: [{ id: 3, name: 'Yard', enabled: true }] } }));
    await page.route('**/api/pipewire/audio/plugin-sources', (r) => r.fulfill({ json: { sources: [] } }));
    await page.goto('/pipewire-input-mixing.php');
    await expect(page.locator('.ig-card')).toHaveCount(1, { timeout: 15_000 });
    await recordNotices(page);
  }
  const member = (page: Page) => page.locator('.ig-card').first().locator('.member-table tbody tr').first();
  const fader = (page: Page) => member(page).locator('input[type="range"][oninput^="UpdateMemberVolume"]');
  const path = '/api/pipewire/audio/input-groups/volume';

  test('a member fader set live but not saved says so; a node not running yet says nothing, as before', async ({ page }) => {
    await open(page);
    await answered(page, path, { json: { status: 'error', message: 'Failed to set volume on PipeWire node', volume: 40 } },
      () => fader(page).fill('40'));
    await answered(page, path, { json: { ...NOT_SAVED, volume: 30 } }, () => fader(page).fill('30'));
    await notices(page).toEqual([NOT_SAVED.message]);
  });

  test('a member mute set live but not saved says so', async ({ page }) => {
    await open(page);
    await answered(page, path, { json: { ...NOT_SAVED, volume: 0 } }, () => member(page).locator('button[onclick^="ToggleMute"]').click());
    await notices(page).toEqual([NOT_SAVED.message]);
  });
});

test.describe('Output Groups', () => {
  test('a group fader set live but not saved says so; one that worked says nothing', async ({ page }) => {
    await page.goto('/pipewire-audio.php');
    const fader = page.locator('input[type="range"][oninput*="ScheduleGroupVolume(0,"]');
    await expect(fader).toBeVisible({ timeout: 15_000 });
    await recordNotices(page);
    const path = '/api/pipewire/audio/group/volume';
    const ns = notSaved('pipewire-audio-groups.json');
    await answered(page, path, { json: { status: 'OK' } }, () => fader.fill('40'));
    await answered(page, path, { json: ns }, () => fader.fill('30'));
    await notices(page).toEqual([ns.message]);
  });
});
