import { test, expect } from './fixtures';
import type { Page, Route } from '@playwright/test';

// The Effects page's two lists of what is running, asked for every second
// (GetRunningEffects() and GetRunningOverlayEffects() in fpp.js), when fppd
// does not answer, or a Stop does not work: an effect that is still on the
// lights must not look stopped, nor an old list pass for the present one.
// (effects-stop-running.spec.ts: a Stop that works.)

const NAME = 'fpp-tests-running-fx';
const json = (body: unknown) => (route: Route) => route.fulfill({ json: body });
const down = (route: Route) => route.fulfill({ status: 503, body: 'fpp-tests' });

// Answers for the lists, which a test can change as it goes.
async function effectsPage(page: Page) {
  const answer = {
    effects: json({ status: 'OK', runningEffects: [{ id: 3, name: NAME }] }) as (r: Route) => Promise<void>,
    overlays: json([]) as (r: Route) => Promise<void>,
    asked: 0,
  };
  await page.route('**/api/fppd/effects', (r) => { answer.asked++; return answer.effects(r); });
  await page.route('**/api/overlays/running', (r) => answer.overlays(r));
  await page.goto('/effects.php');
  await expect(page.locator('#tblRunningEffectsBody tr', { hasText: NAME })).toHaveCount(1, { timeout: 15_000 });
  await expect(page.locator('#divRunningEffects')).toHaveClass(/divRunningEffectsRunning/);
  return answer;
}

test('when fppd stops answering, the page says the list is no longer kept up', async ({ page }) => {
  const answer = await effectsPage(page);
  answer.effects = down;
  await expect(page.locator('#dialogOKPopup')).toContainText('Failed to refresh running effects, reload page to try again.', { timeout: 15_000 });
});

test('an answer with no list of effects shows none running, and the next one is still asked for', async ({ page }) => {
  const answer = await effectsPage(page);
  answer.effects = json({ status: 'OK' });
  await expect(page.locator('#divRunningEffects')).toHaveClass(/divRunningEffectsDisabled/, { timeout: 15_000 });
  await expect(page.locator('#divRunningEffects')).not.toHaveClass(/divRunningEffectsRunning/);
  answer.effects = json({ status: 'OK', runningEffects: [{ id: 3, name: NAME }] });
  await expect(page.locator('#divRunningEffects')).toHaveClass(/divRunningEffectsRunning/, { timeout: 15_000 });
  await expect(page.locator('#tblRunningEffectsBody tr', { hasText: NAME })).toHaveCount(1);
});

test('a Stop that failed says so, and the effect stays listed as running', async ({ page }) => {
  const answer = await effectsPage(page);
  const stops: unknown[] = [];
  await page.route('**/api/command', (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    if (body.command !== 'Effect Stop') return route.fallback();
    stops.push(body.args);
    return route.fulfill({ status: 500, body: 'fpp-tests' });
  });
  const row = page.locator('#tblRunningEffectsBody tr', { hasText: NAME });
  await row.locator('button', { hasText: 'Stop' }).click();
  await expect(page.locator('#dialogOKPopup')).toContainText('Call to Stop Effect Failed');
  expect(stops).toEqual([[NAME]]);
  // Asked for again since, and still there.
  const seen = answer.asked;
  await expect.poll(() => answer.asked, { timeout: 15_000 }).toBeGreaterThan(seen + 1);
  await expect(row).toHaveCount(1);
  await expect(page.locator('#divRunningEffects')).toHaveClass(/divRunningEffectsRunning/);
});

test('overlay effects are dropped from the list while fppd does not answer, and come back when it does', async ({ page }) => {
  const running = json([{ Name: 'fpp-tests-model', effect: { name: 'Bars' } }]);
  const answer = await effectsPage(page);
  answer.overlays = running;
  const row = page.locator('#tblOverlayEffectsBody tr', { hasText: 'fpp-tests-model' });
  await expect(row).toContainText('Bars', { timeout: 15_000 });
  await expect(page.locator('#divOverlayEffects')).toHaveClass(/divOverlayEffectsRunning/);
  answer.overlays = down;
  await expect(row).toHaveCount(0, { timeout: 15_000 });
  await expect(page.locator('#divOverlayEffects')).toHaveClass(/divOverlayEffectsDisabled/);
  answer.overlays = running;
  await expect(row).toHaveCount(1, { timeout: 15_000 });
});
