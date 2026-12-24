import { test, expect } from './fixtures';
import type { Page, Route } from '@playwright/test';
import { container, inPlayer } from './container';
import { usesPipewirePage } from './pw-config-files';
import { CONFIG, cleanupPipeWire, commandLog, standInCommand, standInPwDump } from './pw-helpers';

// The Routing Matrix page (pipewire-routing-matrix.php): which input group
// plays on which output group, which video source feeds which video group, the
// input groups' EQ, and routing presets.  Saves are real: the receiving end is
// the input groups' and video groups' files.  The applies, which restart
// PipeWire, are answered by the test.

test.skip(!container, 'saves the routing inside the run-web.sh container');

const INPUT = 'pipewire-input-groups.json', OUTPUT = 'pipewire-audio-groups.json';
const VIDEO = 'pipewire-video-groups.json', SOURCES = 'pipewire-video-input-sources.json';
const { write, read } = usesPipewirePage(INPUT, OUTPUT, VIDEO, SOURCES);

const PRESETS = `${CONFIG}/routing-presets`;
test.afterEach(() => { inPlayer('sh', '-c', `rm -f ${PRESETS}/fpp-tests*.json; rmdir ${PRESETS} 2>/dev/null || true`); });

const bus = (id: number, name: string, extra: object = {}) =>
  ({ id, name, enabled: true, channels: 2, members: [], outputs: [], routing: {}, ...extra });
const out = (id: number, name: string, enabled = true) => ({ id, name, enabled, channels: 2, members: [] });
const inputGroup = (id: number) => read(INPUT).inputGroups.find((g: any) => g.id === id);

const AUDIO_APPLY = '/api/pipewire/audio/input-groups/apply', VIDEO_APPLY = '/api/pipewire/video/groups/apply';
// Opens the page; returns the applies it asks for, in order.  `answers`
// replaces the answer to a POST of that path.
async function openPage(page: Page, answers: Record<string, Parameters<Route['fulfill']>[0]> = {}) {
  const applies: string[] = [];
  await page.route((u) => u.pathname.startsWith('/api/pipewire/'), (r) => {
    const path = new URL(r.request().url()).pathname;
    if (r.request().method() !== 'POST') return r.fallback();
    const isApply = path === AUDIO_APPLY || path === VIDEO_APPLY;
    if (isApply) applies.push(path);
    if (answers[path]) return r.fulfill(answers[path]);
    return isApply ? r.fulfill({ json: { status: 'OK', message: 'fpp-tests applied' } }) : r.fallback();
  });
  await page.goto('/pipewire-routing-matrix.php');
  await expect(page.locator('#matrixContainer table')).toBeVisible({ timeout: 15_000 });
  return applies;
}

const cell = (page: Page, ig: number, og: number) => page.locator(`td[data-ig="${ig}"][data-og="${og}"]`);
const route = (page: Page, ig: number, og: number) => cell(page, ig, og).locator('input[type="checkbox"]');
const videoRoute = (page: Page, group: number, source: string) =>
  page.locator(`#videoMatrixContainer input[name="vr_group_${group}"][value="${source}"]`);
const saveAndApply = (page: Page) => page.locator('button[onclick="SaveAndApply()"]');
const notice = (page: Page, text: string) => page.locator('.jGrowl-message', { hasText: text });
const unsaved = (page: Page) => page.locator('#dirtyIndicator.show');

function seedVideo() {
  write(VIDEO, { videoOutputGroups: [
    { id: 1, name: 'Wall', enabled: true, members: [{ type: 'overlay', overlayModel: 'M' }] },
    { id: 2, name: 'Porch', enabled: true, videoSource: 'fpp_video_src_7_cam', members: [] },
  ] });
  write(SOURCES, { videoInputSources: [{ id: 7, name: 'Cam', enabled: true, type: 'videotestsrc' }] });
}

test('routes, mutes and video sources set on the matrix are saved for their own groups, then applied', async ({ page }) => {
  write(INPUT, { inputGroups: [
    bus(1, 'Music', { outputs: [3], routing: { 3: { volume: 80, mute: false } }, volume: 66 }),
    bus(2, 'Mic', { outputs: [3, 4], routing: { 3: { volume: 50, mute: false }, 4: { volume: 40, mute: true } } }),
  ] });
  write(OUTPUT, { groups: [out(3, 'Yard'), out(4, 'House')] });
  seedVideo();
  const applies = await openPage(page);
  await expect(route(page, 1, 3)).toBeChecked();
  await expect(route(page, 1, 4)).not.toBeChecked();
  await expect(videoRoute(page, 2, 'fpp_video_src_7_cam')).toBeChecked();

  await route(page, 1, 4).check();
  await route(page, 2, 3).uncheck();
  await cell(page, 1, 3).locator('button.btn-mute').click();
  await cell(page, 2, 4).locator('button.btn-mute').click();
  await videoRoute(page, 1, 'fpp_video_src_7_cam').check();
  await videoRoute(page, 2, '').check();
  await expect(unsaved(page)).toBeVisible();
  expect(inputGroup(1).outputs, 'saved before Save').toEqual([3]);

  await saveAndApply(page).click();
  await expect(notice(page, 'fpp-tests applied')).toBeVisible();
  await expect(unsaved(page)).toHaveCount(0);
  expect(applies).toEqual([VIDEO_APPLY, AUDIO_APPLY]);
  expect(inputGroup(1)).toMatchObject({ name: 'Music', volume: 66, outputs: [3, 4],
    routing: { 3: { volume: 80, mute: true }, 4: { volume: 100, mute: false } } });
  // An unticked route keeps its level for when it is ticked again.
  expect(inputGroup(2)).toMatchObject({ name: 'Mic', outputs: [4],
    routing: { 3: { volume: 50, mute: false }, 4: { volume: 40, mute: false } } });
  expect(read(VIDEO).videoOutputGroups).toEqual([
    { id: 1, name: 'Wall', enabled: true, members: [{ type: 'overlay', overlayModel: 'M' }], videoSource: 'fpp_video_src_7_cam' },
    { id: 2, name: 'Porch', enabled: true, videoSource: '', members: [] },
  ]);
});

// Regression: fpp 43d4b15ac.
test('saving the matrix keeps the routes to an output group that is switched off', async ({ page }) => {
  write(INPUT, { inputGroups: [bus(1, 'Music', { outputs: [3, 4, 9],
    routing: { 4: { volume: 40, mute: false }, 9: { volume: 50, mute: false } } })] });
  write(OUTPUT, { groups: [out(3, 'Yard'), out(4, 'House', false)] });
  await openPage(page);
  await expect(page.locator('td[data-ig="1"]')).toHaveCount(1);
  await saveAndApply(page).click();
  await expect(notice(page, 'fpp-tests applied')).toBeVisible();
  expect(inputGroup(1).outputs).toContain(3);
  expect(inputGroup(1).outputs).toContain(4);
  expect(inputGroup(1).routing['4']).toEqual({ volume: 40, mute: false });
  // No group 9 any more: a new group given that number must not start with its routes.
  expect(inputGroup(1).outputs).not.toContain(9);
  expect(inputGroup(1).routing).not.toHaveProperty('9');
});

test.describe('failures', () => {
  test.beforeEach(() => {
    write(INPUT, { inputGroups: [bus(1, 'Music')] });
    write(OUTPUT, { groups: [out(3, 'Yard')] });
    seedVideo();
  });
  const refused = { status: 500, json: { status: 'ERROR', saved: false, message: 'fpp-tests refusal' } };

  test('an audio routing save or apply that fails says so and stays unsaved', async ({ page }) => {
    let applies = await openPage(page, { '/api/pipewire/audio/routing': refused });
    await route(page, 1, 3).check();
    await saveAndApply(page).click();
    await expect(notice(page, 'Failed to save routing.')).toBeVisible();
    await expect(unsaved(page)).toBeVisible();
    expect(applies).toEqual([]);

    await page.unrouteAll();
    applies = await openPage(page, { [AUDIO_APPLY]: refused });
    await route(page, 1, 3).check();
    await saveAndApply(page).click();
    await expect(notice(page, 'Failed to apply routing.')).toBeVisible();
    await expect(unsaved(page)).toBeVisible();
  });

  for (const [what, path] of [['save', '/api/pipewire/video/routing'], ['apply', VIDEO_APPLY]]) {
    test(`a video routing ${what} that fails is not reported as applied`, async ({ page }) => {
      await openPage(page, { [path]: refused });
      await videoRoute(page, 1, 'fpp_video_src_7_cam').check();
      await saveAndApply(page).click();
      await expect(page.locator('.jGrowl-message').first()).toBeVisible();
      test.fail(true, 'SaveVideoRouting() goes on the same way from its error handlers, so the page says applied (FUTURE.md)');
      const said = await page.locator('.jGrowl-message').allTextContents();
      expect(said.join(' ')).toMatch(/fail|refusal|could not|not saved/i);
    });
  }
});

test.describe('EQ', () => {
  const band = (freq: number, gain: number) => ({ type: 'bq_peaking', freq, gain, q: 1.4 });
  const bands = (id: number) => inputGroup(id).effects?.eq?.bands.map((b: any) => b.freq);

  test('removing an EQ band takes the one picked, and adding one keeps the rest', async ({ page }) => {
    write(INPUT, { inputGroups: [
      bus(1, 'Music', { effects: { eq: { enabled: true, bands: [band(60, 3)] } } }),
      bus(2, 'Mic', { effects: { eq: { enabled: true, bands: [band(100, -2), band(500, 4), band(9000, 1)] } } }),
    ] });
    write(OUTPUT, { groups: [out(3, 'Yard')] });
    await openPage(page);
    const shown = page.locator('#eqBands_2 .eq-band');
    await expect(shown).toHaveCount(3);
    await shown.nth(1).locator('button[onclick^="RemoveEQBand"]').click();
    await expect(shown).toHaveCount(2);
    expect(bands(2)).toEqual([100, 9000]);
    await page.locator('button[onclick="AddEQBand(2)"]').click();
    await expect(shown).toHaveCount(3);
    expect(inputGroup(2).effects.eq).toEqual({ enabled: true, bands: [band(100, -2), band(9000, 1), band(1000, 0)] });
    expect(bands(1), "the other group's EQ").toEqual([60]);
  });

  test("moving a band's gain, frequency and Q changes that band of the running bus, and is kept", async ({ page }) => {
    write(INPUT, { inputGroups: [bus(1, 'Music', { effects: { eq: { enabled: true, bands: [band(60, 3)] } } }),
      bus(2, 'Mic', { effects: { eq: { enabled: true, bands: [band(100, -2), band(500, 4)] } } })] });
    write(OUTPUT, { groups: [out(3, 'Yard')] });
    // The buses' EQ, running: a stand-in pw-dump, and a pw-cli that logs what it is told.
    standInPwDump([51, 52].map((id, i) => ({ id, type: 'PipeWire:Interface:Node', info: { state: 'running', props: { 'node.name': `fpp_fx_ig_${i + 1}` } } })));
    standInCommand('pw-cli', '');
    try {
      await openPage(page);
      const second = page.locator('#eqBand_2_1');
      await second.locator('input[type=range]').fill('-6.5');
      await expect(page.locator('#gainVal_2_1')).toHaveText('-6.5 dB');
      await second.locator('input[onchange*="\'freq\'"]').fill('630');
      await second.locator('input[onchange*="\'freq\'"]').press('Tab');
      await second.locator('input[onchange*="\'q\'"]').fill('2.5');
      await second.locator('input[onchange*="\'q\'"]').press('Tab');
      await expect.poll(() => inputGroup(2).effects.eq.bands).toEqual([band(100, -2), { type: 'bq_peaking', freq: 630, gain: -6.5, q: 2.5 }]);
      expect(inputGroup(1).effects.eq.bands, "the other bus's EQ").toEqual([band(60, 3)]);
      const told = commandLog('pw-cli').filter((l) => l.startsWith('set-param'));
      for (const p of ['"eq_l_1:Gain": -6.5', '"eq_r_1:Gain": -6.5', '"eq_l_1:Freq": 630', '"eq_r_1:Q": 2.5']) {
        expect(told.filter((l) => l.includes(p)), p).toHaveLength(1);
      }
      expect(told.filter((l) => !l.startsWith('set-param 52 ')), 'another node was told').toEqual([]);
    } finally {
      cleanupPipeWire();
    }
  });

  test('changing the EQ keeps the routes ticked but not saved yet', async ({ page }) => {
    write(INPUT, { inputGroups: [bus(1, 'Music')] });
    write(OUTPUT, { groups: [out(3, 'Yard')] });
    await openPage(page);
    await route(page, 1, 3).check();
    await expect(route(page, 1, 3)).toBeChecked();
    await page.locator('#eqEnable_1').check();
    await expect(page.locator('#eqBands_1 .eq-band')).toHaveCount(3);
    test.fail(true, 'each EQ change reloads the whole matrix over the unsaved routes (FUTURE.md)');
    await expect(route(page, 1, 3)).toBeChecked({ timeout: 2_000 });
  });
});

test('a routing preset is saved, loaded and deleted by name, asking before it overwrites or deletes', async ({ page }) => {
  write(INPUT, { inputGroups: [bus(1, 'Music', { outputs: [3] })] });
  write(OUTPUT, { groups: [out(3, 'Yard'), out(4, 'House')] });
  await openPage(page);
  const savePreset = async (name: string) => {
    await page.locator('#presetName').fill(name);
    await page.locator('button[onclick="SavePreset()"]').click();
    await expect(preset(name)).toBeVisible();
  };
  const preset = (name: string) => page.locator('.preset-item').filter({ has: page.locator('strong', { hasText: new RegExp(`^${name}$`) }) });
  await savePreset('fpp-tests day');
  await route(page, 1, 4).check();
  await route(page, 1, 3).uncheck();
  // The page reads the matrix again a second after an apply; wait for that, so
  // it is the preset's own reload that is seen below.
  const reread = page.waitForResponse((r) => r.url().endsWith('/api/pipewire/audio/routing') && r.request().method() === 'GET');
  await saveAndApply(page).click();
  await expect(notice(page, 'fpp-tests applied')).toBeVisible();
  await reread;
  expect(inputGroup(1).outputs).toEqual([4]);
  await savePreset('fpp-tests night');

  // Refused at the question, nothing changes.
  const load = preset('fpp-tests day').locator('button', { hasText: 'Load' });
  page.once('dialog', (d) => d.dismiss());
  await load.click();
  expect(inputGroup(1).outputs).toEqual([4]);
  page.once('dialog', (d) => d.accept());
  await load.click();
  await expect(route(page, 1, 3)).toBeChecked();
  await expect(route(page, 1, 4)).not.toBeChecked();
  expect(inputGroup(1).outputs).toEqual([3]);

  const del = preset('fpp-tests day').locator('button', { hasText: /^\s*$/ });
  page.once('dialog', (d) => d.dismiss());
  await del.click();
  await expect(preset('fpp-tests day')).toBeVisible();
  page.once('dialog', (d) => d.accept());
  await del.click();
  await expect(preset('fpp-tests day')).toHaveCount(0);
  await expect(preset('fpp-tests night')).toBeVisible();
  expect(inPlayer('ls', PRESETS).trim()).toBe('fpp-tests night.json');
});

test('with nothing to route it says what to make first', async ({ page }) => {
  write(OUTPUT, { groups: [] });
  await page.goto('/pipewire-routing-matrix.php');
  await expect(page.locator('#matrixContainer')).toContainText('No output groups configured');
  await expect(page.locator('#matrixContainer a')).toHaveAttribute('href', 'pipewire-audio.php');
  write(OUTPUT, { groups: [out(3, 'Yard')] });
  await page.reload();
  await expect(page.locator('#matrixContainer')).toContainText('No input groups configured');
  await expect(page.locator('#matrixContainer a')).toHaveAttribute('href', 'pipewire-input-mixing.php');
  await expect(page.locator('#effectsSection')).toBeHidden();
});
