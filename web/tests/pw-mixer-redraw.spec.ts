import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';

// The mixer (www/js/pipewire-mixer.js) redrawing from the server while
// someone is using it: a fader being moved is not pulled back by an answer
// that is out of date, but does follow a change made somewhere else.  What
// each fader writes is pw-mixer-writes.spec.ts's.

async function mixer(page: Page) {
  const sent: any[] = [];
  await page.route(/\/api\/pipewire\//, (r) => {
    if (r.request().method() !== 'GET') sent.push(JSON.parse(r.request().postData() || '{}'));
    return r.fulfill({ json: { status: 'OK' } });
  });
  await page.goto('/about.php');
  await page.addScriptTag({ url: '/js/pipewire-mixer.js' });
  await page.evaluate(() => {
    document.body.insertAdjacentHTML('beforeend', "<input id='slider' type='range' value='100'><div id='pwMixerBody'></div>");
    localStorage.setItem('pwMixerOpenSections', JSON.stringify({ streams: true, groups: true, inputs: true, routing: true }));
  });
  return sent;
}

// The server's answer, and the mixer drawn from it.
const draw = (page: Page, volume: unknown, more: object = {}) => page.evaluate(([v, m]) => {
  const w = window as any;
  w.pwMixer.data = { slots: [], slotVolumes: {}, inputGroups: [], nodeStates: {}, entities: {},
    groups: [{ id: 1, name: 'Yard', enabled: true, volume: v, mute: false, members: [] }], routing: [], ...(m as object) };
  w.PWMixerRender(true);
}, [volume, more] as const);
const FADER = '#pwm_group_0';
const shown = (page: Page) => page.locator(FADER).inputValue();

test('a fader just moved holds against the old value, and follows a new one from elsewhere', async ({ page }) => {
  const sent = await mixer(page);
  await draw(page, 50);
  await page.locator(FADER).fill('70');
  // The poll already on its way still has 50.
  await draw(page, 50);
  expect(await shown(page)).toBe('70');
  // The server has it: from then on, 50 is somebody setting it back.
  await draw(page, 70);
  await draw(page, 50);
  expect(await shown(page)).toBe('50');

  // A different value straight away is another browser's or a playlist's.
  await page.locator(FADER).fill('80');
  await draw(page, 30);
  expect(await shown(page)).toBe('30');
  // Sent a moment after the fader stops, not as it moves.
  await expect.poll(() => sent.length).toBeGreaterThan(0);
});

test('a fader swept along sends where it stopped, not every step', async ({ page }) => {
  const sent = await mixer(page);
  await draw(page, 50);
  await page.locator(FADER).evaluate((el: HTMLInputElement) => {
    for (const v of ['55', '60', '65', '72']) { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); }
  });
  await expect.poll(() => sent).toEqual([{ sink: 'fpp_group_yard', volume: 72 }]);
  // A write per step would come before the next one's.
  await page.locator(FADER).fill('40');
  await expect.poll(() => sent.at(-1).volume).toBe(40);
  expect(sent.map((s) => s.volume)).toEqual([72, 40]);
});

test('a drag still going on is known, and one that never ended is forgotten', async ({ page }) => {
  await mixer(page);
  await draw(page, 50);
  const dragging = () => page.evaluate(() => (window as any).PWMixerDragging());
  expect(await dragging()).toBe(false);
  await page.locator(FADER).dispatchEvent('pointerdown');
  expect(await dragging()).toBe(true);
  await page.locator(FADER).dispatchEvent('pointerup');
  expect(await dragging()).toBe(false);
  await page.locator(FADER).dispatchEvent('pointerdown');
  await page.evaluate(() => { const d = (window as any).pwMixer.dragging; for (const k in d) d[k] -= 4000; });
  expect(await dragging()).toBe(false);
});

test('an output in error is red, and a level that is no number is full, not blank', async ({ page }) => {
  await mixer(page);
  await draw(page, 'loud', { nodeStates: { fpp_group_yard: 'error' } });
  await expect(page.locator('.pw-mixer-strip', { has: page.locator(FADER) }).locator('i[title=Error]')).toHaveClass(/text-danger/);
  expect(await shown(page)).toBe('100');
});

test('muting a route works on the one clicked, whichever bus it is on', async ({ page }) => {
  const sent = await mixer(page);
  const path = (mute: boolean) => [{ outputGroupId: 1, outputGroupName: 'Yard', connected: true, volume: 80, mute }];
  await draw(page, 50, { routing: [{ inputGroupId: 3, inputGroupName: 'Mics', paths: path(false) }, { inputGroupId: 4, inputGroupName: 'Show', paths: path(true) }] });
  await page.evaluate(() => (window as any).PWMixerToggleMute('pwm_route_4_1'));
  await expect.poll(() => sent.length).toBe(1);
  // The second bus's route was muted: this turns it on.
  expect(sent[0]).toMatchObject({ inputGroupId: 4, outputGroupId: 1, mute: false });
});
