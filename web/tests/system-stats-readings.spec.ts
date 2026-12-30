import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container, inPlayer } from './container';
import { answerUpdateCheck } from './standin-http';
import { setSettingInFile, snapshotSettings } from './settings-file';

// The System Stats page when something is wrong or unusual: a health check
// that finds the media pipeline broken, or cannot run at all, readings in the
// red, a temperature shown in Fahrenheit, and media on a drive of its own.

test.beforeEach(async ({ page }) => { await answerUpdateCheck(page); });

async function health(page: Page, checks: object[]) {
  await page.route('**/healthCheckSSE.php*', (r) => r.fulfill({ contentType: 'text/event-stream',
    body: [...checks, { id: 'done', summary: { pass: 0, warn: 0, fail: 0 } }].map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') }));
}
const says = (page: Page, text: string) => expect(page.locator('.jGrowl-notification', { hasText: text })).toBeVisible();

test('a broken GStreamer offers to restart fppd, asks first, and says how it went', async ({ page }) => {
  await health(page, [{ id: 'gstreamer', status: 'fail', message: 'no pipeline' }, { id: 'pipewire', status: 'pass', message: 'ok' }, { id: 'network', status: 'caution', message: 'slow' }]);
  let answer = 200, asked = 0;
  await page.route('**/api/system/fppd/restart', (r) => { asked++; return r.fulfill({ status: answer, json: {} }); });
  let accept = false;
  const questions: string[] = [];
  page.on('dialog', (d) => { questions.push(d.message()); return accept ? d.accept() : d.dismiss(); });
  await page.goto('/system-stats.php');
  const button = page.locator('#btnRestartFPPDMedia');
  await button.click();
  expect(questions[0]).toContain('playing sequence or audio will be interrupted');
  expect(asked, 'restarted without a yes').toBe(0);

  accept = true;
  await button.click();
  await says(page, 'FPPD restart requested');
  expect(asked).toBe(1);
  // It checks again by itself; a restart that fails says so.
  await expect(button).toBeEnabled({ timeout: 20_000 });
  answer = 500;
  await button.click();
  await says(page, 'FPPD restart failed');
});

test('a PipeWire restart that goes wrong shows the reason', async ({ page }) => {
  await health(page, [{ id: 'pipewire', status: 'fail', message: 'dead' }]);
  let status = 200;
  await page.route('**/api/pipewire/audio/services/restart', (r) => r.fulfill({ status, json: { status: 'ERROR', message: 'fpp-tests: unit failed' } }));
  page.on('dialog', (d) => d.accept());
  await page.goto('/system-stats.php');
  const button = page.locator('#healthRecoveryActions button');
  await button.click();
  await says(page, 'fpp-tests: unit failed');
  await expect(button).toBeEnabled({ timeout: 20_000 });
  status = 500;
  await button.click();
  await says(page, 'Failed to restart audio services');
});

test('a health check that cannot run says so, and can be run again', async ({ page }) => {
  await page.route('**/healthCheckSSE.php*', (r) => r.abort());
  await page.goto('/system-stats.php');
  await expect(page.locator('#healthCheckOutput')).toContainText('Failed to run health check');
  await expect(page.locator('#btnStartHealthCheck')).toBeEnabled();
});

test.describe('readings', () => {
  test.skip(!container, 'changes a setting inside the run-web.sh container');
  let restore: () => void;
  test.beforeEach(async ({ page }) => {
    restore = snapshotSettings();
    // The page's own health check pings the internet.
    await health(page, []);
  });
  test.afterEach(() => restore());

  test('a temperature is shown in the unit chosen, and its colour is by how hot it is in either', async ({ page }) => {
    let celsius = 0;
    // Since fpp#3476 the page takes the sensors from the status fpp.js holds, so
    // the status socket stays silent and fpp.js polls for it.
    await page.routeWebSocket('**/fppdws', () => {});
    await page.route('**/api/system/status*', async (r) => {
      const response = await r.fetch();
      return r.fulfill({ response, json: { ...(await response.json()), sensors: [{ label: 'CPU: ', valueType: 'Temperature', value: celsius }] } });
    });
    const LEVELS = [[50, 'success'], [70, 'warning'], [90, 'danger']] as const;
    for (const [inF, unit, shown] of [['0', '°C', [50, 70, 90]], ['1', '°F', [122, 158, 194]]] as const) {
      setSettingInFile('temperatureInF', inF);
      for (const [i, [c, colour]] of LEVELS.entries()) {
        celsius = c;
        await page.goto(`/system-stats.php?t=${inF}${c}`);
        await expect(page.locator('#tempValue')).toHaveText(`${shown[i]}${unit}`);
        await expect(page.locator('#tempGaugeFill')).toHaveClass(new RegExp(`fpp-gauge__fill--${colour}`));
      }
    }
  });

  test('a disk over 85% full is warned about, and one with room is not', async ({ page }) => {
    // The player's own page, with another free space printed into it.
    let free = 0;
    await page.route('**/system-stats.php?t=*', async (r) => {
      const response = await r.fetch();
      const body = (await response.text()).replace(/var rootUsed = [^;]+/, `var rootUsed = ${100 - free}`)
        .replace(/var rootTotal = [^;]+/, 'var rootTotal = 100').replace(/var rootFree = [^;]+/, `var rootFree = ${free}`)
        .replace(/var rootPct = [^;]+/, `var rootPct = ${100 - free}`);
      return r.fulfill({ response, body });
    });
    for (const [f, warned] of [[14, true], [16, false]] as const) {
      free = f;
      await page.goto(`/system-stats.php?t=${f}`);
      await expect(page.locator('#root-info')).toContainText(`${100 - f} `);
      await expect(page.locator('#disk-warning')).toBeVisible({ visible: warned });
    }
  });

  test('media on a drive of its own has its own row', async ({ page }) => {
    await page.goto('/system-stats.php');
    const before = await page.locator('#media-row').isVisible();
    inPlayer('sh', '-c', `mv /usr/bin/findmnt /usr/bin/findmnt.fpp-tests && printf '%s\\n' '#!/bin/sh' 'case "$*" in "-n -o SOURCE /") echo /dev/mmcblk0p2;; "-n -o SOURCE "*media*) echo /dev/sda1;; *) exec /usr/bin/findmnt.fpp-tests "$@";; esac' > /usr/bin/findmnt && chmod 755 /usr/bin/findmnt
      command -v colrm > /dev/null || { printf '%s\\n' '#!/bin/sh' 'exec cut -c6-' > /usr/local/bin/colrm; chmod 755 /usr/local/bin/colrm; }`);
    try {
      await page.goto('/system-stats.php?t=drive');
      await expect(page.locator('#media-row')).toBeVisible();
      await expect(page.locator('#media-device')).toHaveText('sda1');
      await expect(page.locator('#root-device')).toHaveText('mmcblk0p2');
      await expect(page.locator('#media-info')).toHaveText(/^[\d.]+ \w+ \/ [\d.]+ \w+ \([\d.]+ \w+ free\)$/);
    } finally {
      inPlayer('sh', '-c', 'mv -f /usr/bin/findmnt.fpp-tests /usr/bin/findmnt; rm -f /usr/local/bin/colrm');
    }
    expect(before, 'the control: one drive has no media row').toBe(false);
  });
});
