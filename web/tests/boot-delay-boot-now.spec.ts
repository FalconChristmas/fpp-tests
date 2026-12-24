import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';

// While fppinit holds fppd back at boot (the Boot Delay setting), every page
// says how long is left, with a Boot Now button that ends the wait.  The
// status and the request are answered by the test.

async function open(page: Page, status: object, skip: { status: number; json: object }) {
  const asked: string[] = [];
  await page.routeWebSocket('**/fppdws', (ws) => ws.close());
  await page.route('**/api/system/status**', async (route) => {
    const response = await route.fetch();
    const json = { ...(await response.json()), fppd: 'Not Running', status: 'stopped', status_name: 'stopped', bootDelayActive: 1, ...status };
    return route.fulfill({ response, json });
  });
  await page.route('**/api/system/fppd/skipBootDelay', (route) => {
    asked.push(route.request().method());
    return route.fulfill(skip);
  });
  await page.goto('/index.php');
  return asked;
}

const now = () => Math.floor(Date.now() / 1000);
const TOAST = '.jGrowl-notification';
const NO_BUTTON = "the banner escapes a warning's text since 69b499d9f, so the button's HTML is shown as text (FUTURE.md)";

test('a boot delay is shown with the time left, not as fppd being down', async ({ page }) => {
  await open(page, { bootDelayStart: now(), bootDelayDuration: '600' }, { status: 200, json: { status: 'OK' } });
  const warning = page.locator('#warningsDiv');
  await expect(warning).toContainText(/Boot Delay in Progress - (10m 0s|9m \d+s) remaining/, { timeout: 15_000 });
  await expect(warning).not.toContainText('FPPD Daemon is not running');
});

test('a boot delay that waits for the time says so, with the time left of its 5 minutes', async ({ page }) => {
  await open(page, { bootDelayStart: now(), bootDelayDuration: 'auto' }, { status: 200, json: { status: 'OK' } });
  await expect(page.locator('#warningsDiv')).toContainText(
    /Waiting for valid system time \(max 5 minutes\) - (5m 0s|4m \d+s) remaining/, { timeout: 15_000 });
});

test('Boot Now ends the wait', async ({ page }) => {
  test.fail(true, NO_BUTTON);
  const asked = await open(page, { bootDelayStart: now(), bootDelayDuration: '600' }, { status: 200, json: { status: 'OK' } });
  await page.locator('#warningsDiv').getByRole('button', { name: 'Boot Now' }).click({ timeout: 15_000 });
  await expect.poll(() => asked).toEqual(['POST']);
  await expect(page.locator(TOAST, { hasText: 'Boot delay skip requested' })).toBeVisible();
});

test('a Boot Now that failed is reported', async ({ page }) => {
  test.fail(true, NO_BUTTON);
  await open(page, { bootDelayStart: now(), bootDelayDuration: '600' }, { status: 500, json: {} });
  await page.locator('#warningsDiv').getByRole('button', { name: 'Boot Now' }).click({ timeout: 15_000 });
  await expect(page.locator('.modal.show')).toContainText('Failed to skip boot delay');
  await expect(page.locator(TOAST, { hasText: 'Boot delay skip requested' })).toHaveCount(0);
});
