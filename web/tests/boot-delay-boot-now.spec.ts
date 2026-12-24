import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import type { Page } from '@playwright/test';

// While fppinit holds fppd back at boot (the Boot Delay setting), the
// Status page says how long is left, with a Boot Now button that ends the wait.
// The status and the request are answered by the test.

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

test('a boot delay is shown with the time left, not as fppd being down', async ({ page }) => {
  await open(page, { bootDelayStart: now(), bootDelayDuration: '600' }, { status: 200, json: { status: 'OK' } });
  const warning = page.locator('#warningsDiv');
  await expect(warning).toContainText(/Boot Delay in Progress - (10m 0s|9m \d+s) remaining/, { timeout: 15_000 });
  await expect(warning).not.toContainText('FPPD Daemon is not running');
});

// Auto waits for the network and the time only, and nothing there looks for a
// skip: Boot Now said "FPPD will start shortly" and changed nothing.
// Regression: fpp 748823768.
test('a boot delay on Auto says what it waits for, with no Boot Now and no countdown', async ({ page }) => {
  await open(page, { bootDelayStart: now(), bootDelayDuration: 'auto' }, { status: 200, json: { status: 'OK' } });
  const warning = page.locator('#warningsDiv');
  await expect(warning).toContainText('Waiting for the network and the system time', { timeout: 15_000 });
  await expect(warning).not.toContainText('remaining');
  await expect(warning.getByRole('button', { name: 'Boot Now' })).toHaveCount(0);
});

test('Boot Now ends the wait', async ({ page }) => {
  // Regression: the banner showed the button's HTML as text from 69b499d9f on; fixed in fpp 43266f3ce.
  const asked = await open(page, { bootDelayStart: now(), bootDelayDuration: '600' }, { status: 200, json: { status: 'OK' } });
  await page.locator('#warningsDiv').getByRole('button', { name: 'Boot Now' }).click({ timeout: 15_000 });
  await expect.poll(() => asked).toEqual(['POST']);
  await expect(page.locator(TOAST, { hasText: 'Boot delay skip requested' })).toBeVisible();
});

test('a Boot Now that failed is reported', async ({ page }) => {
  await open(page, { bootDelayStart: now(), bootDelayDuration: '600' }, { status: 500, json: {} });
  await page.locator('#warningsDiv').getByRole('button', { name: 'Boot Now' }).click({ timeout: 15_000 });
  await expect(page.locator('.modal.show')).toContainText('Failed to skip boot delay');
  await expect(page.locator(TOAST, { hasText: 'Boot delay skip requested' })).toHaveCount(0);
});

// Regression: fpp 748823768.
test('a Boot Now that came too late says there was nothing to skip', async ({ page }) => {
  await open(page, { bootDelayStart: now(), bootDelayDuration: '600' },
    { status: 200, json: { status: 'error', message: 'No boot delay in progress' } });
  await page.locator('#warningsDiv').getByRole('button', { name: 'Boot Now' }).click({ timeout: 15_000 });
  await expect(page.locator(TOAST, { hasText: 'No boot delay in progress' })).toBeVisible();
  await expect(page.locator(TOAST, { hasText: 'Boot delay skip requested' })).toHaveCount(0);
});

// Regression: fpp 748823768.
test('the API refuses to skip a Boot Delay of Auto, which nothing would skip', async ({ request }) => {
  test.skip(!container, 'writes the boot delay file in the player');
  const tmp = '/home/fpp/media/tmp';
  const skip = async () => (await (await request.post('/api/system/fppd/skipBootDelay')).json()).status;
  try {
    inPlayer('sh', '-c', `mkdir -p ${tmp}; rm -f ${tmp}/boot_delay_skip; echo 1767225600,auto > ${tmp}/boot_delay`);
    expect(await skip()).toBe('error');
    expect(inPlayer('sh', '-c', `test -e ${tmp}/boot_delay_skip && echo yes || echo no`).trim()).toBe('no');
    // The control: a timed one is skipped.
    inPlayer('sh', '-c', `echo 1767225600,60 > ${tmp}/boot_delay`);
    expect(await skip()).toBe('OK');
  } finally {
    inPlayer('sh', '-c', `rm -f ${tmp}/boot_delay ${tmp}/boot_delay_skip`);
  }
});

// Regression: fpp 748823768.
test('Boot Now is a small button, like the Fix buttons of other warnings', async ({ page }) => {
  await open(page, { bootDelayStart: now(), bootDelayDuration: '600' }, { status: 200, json: { status: 'OK' } });
  const button = page.locator('#warningsDiv').getByRole('button', { name: 'Boot Now' });
  await expect(button).toBeVisible({ timeout: 15_000 });
  const [is, small] = await button.evaluate((b) => {
    const fix = document.createElement('a');
    fix.className = 'btn btn-sm btn-outline-primary';
    fix.textContent = 'Fix';
    b.after(fix);
    const h = [b, fix].map((e) => e.getBoundingClientRect().height);
    fix.remove();
    return h;
  });
  expect(Math.abs(is - small)).toBeLessThan(1);
});

// Regression: fpp 45802c808.
test('drawing the same status again does not show the page\'s own warnings twice', async ({ page }) => {
  for (const [status, text] of [
    [{ bootDelayStart: now(), bootDelayDuration: '600' }, 'Boot Delay in Progress'],
    [{ bootDelayActive: 0 }, 'FPPD Daemon is not running'],
  ] as const) {
    await open(page, status, { status: 200, json: { status: 'OK' } });
    const line = page.locator('#warningsDiv li', { hasText: text });
    await expect(line).toHaveCount(1, { timeout: 15_000 });
    // As a click on the temperature unit does; read at once, before a new
    // status replaces the one that was drawn.
    const lines = await page.evaluate((t) => {
      const w = window as any;
      w.triggerStatusChangeFunctions();
      w.triggerStatusChangeFunctions();
      return [...document.querySelectorAll('#warningsDiv li')].filter((li) => li.textContent!.includes(t)).length;
    }, text);
    expect(lines, text).toBe(1);
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  }
});
