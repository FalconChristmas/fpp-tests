import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container, inPlayer } from './container';
import { putFile } from './settings-file';

// A Troubleshooting command that could not be run is said to be so, by name:
// the page is read by someone whose player is already in trouble, and an
// output that never comes looks like a command with nothing to report.

test.skip(!container, 'runs the troubleshooting commands inside the run-web.sh container');

const HELPER = '**/troubleshootingHelper.php?*';
const keyOf = (url: string) => new URL(url).searchParams.get('key') ?? '';
const tab = (page: Page, grp: string) => page.locator(`#pills-${grp}-tab`);

test("each tab asks for its own commands, and names each one that didn't answer", async ({ page }) => {
  // Every command answers until the page is up, and none does after that.
  let down = false;
  await page.route(HELPER, (r) => down ? r.fulfill({ status: 500, body: 'no' }) : r.fulfill({ contentType: 'text/plain', body: 'fpp-tests\n' }));
  await page.goto('/troubleshooting.php');
  const first = page.locator('#pills-tabContent .tab-pane.active pre');
  for (const pre of await first.all()) await expect(pre).toHaveText('fpp-tests');
  // Noted instead of shown: a dialog for each would cover the tabs.
  await page.evaluate(() => {
    (window as any).fppTestsErrors = [];
    (window as any).DialogError = (title: string, text: string) => (window as any).fppTestsErrors.push(`${title}: ${text}`);
  });
  down = true;

  const groups = await page.locator('#pills-tab button').evaluateAll((bs) => bs.map((b) => b.id.replace(/^pills-(.*)-tab$/, '$1')));
  expect(groups.length).toBeGreaterThan(10);
  // The first is open already: last, so that it is opened again.
  for (const grp of [...groups.slice(1), groups[0]]) {
    await page.evaluate(() => { (window as any).fppTestsErrors = []; });
    await tab(page, grp).click();
    await expect(page.locator(`#pills-${grp}`)).toBeVisible();
    const keys = await page.locator(`#pills-${grp} [id^="command_"]`).evaluateAll((ps) => ps.map((p) => p.id.replace('command_', '')));
    expect(keys.length, `${grp} has no commands`).toBeGreaterThan(0);
    await expect.poll(() => page.evaluate(() => [...(window as any).fppTestsErrors].sort()), { message: grp })
      .toEqual(keys.map((k) => `Failed to query command: Error: Unable to query for ${k}`).sort());
  }
});

test('a media report that failed is tried again the next time its tab is opened', async ({ page }) => {
  let asked = 0;
  await page.route(HELPER, (r) => {
    if (keyOf(r.request().url()) !== 'MediaFileReport') return r.fulfill({ contentType: 'text/plain', body: 'fpp-tests\n' });
    return ++asked === 1 ? r.fulfill({ status: 500, body: 'no' }) : r.fulfill({ contentType: 'text/plain', body: 'fpp-tests report\n' });
  });
  await page.goto('/troubleshooting.php');
  await tab(page, 'MediaFiles').click();
  const dialog = page.locator('.modal.show', { hasText: 'Error: Unable to query for MediaFileReport' });
  await expect(dialog).toBeVisible();
  // Bootstrap ignores a close while the dialog fades in.
  await page.waitForFunction(() => {
    const el = document.querySelector('.modal.show');
    const m = el && (window as any).bootstrap.Modal.getInstance(el);
    return !!m && m._isShown && !m._isTransitioning;
  });
  await dialog.getByRole('button', { name: 'Close' }).first().click();
  await expect(page.locator('.modal.show, .modal-backdrop')).toHaveCount(0);

  await tab(page, 'Disk').click();
  await expect(page.locator('#pills-Disk')).toBeVisible();
  await tab(page, 'MediaFiles').click();
  await expect(page.locator('#command_MediaFileReport')).toHaveText('fpp-tests report');
  expect(asked).toBe(2);
});

test("a web page's command that fails says so as text, and an unknown one is refused", async ({ page, request }) => {
  // The web pages are fetched with curl; this one, first on sudo's path, can't.
  const CURL = '/usr/local/sbin/curl';
  const there = inPlayer('sh', '-c', `test -e ${CURL} && echo yes || echo no`).trim();
  if (there === 'yes') throw new Error(`${CURL} is there already; not replacing it`);
  putFile(CURL, '#!/bin/sh\nexit 7\n');
  try {
    inPlayer('chmod', '755', CURL);
    await page.goto('/troubleshooting.php');
    await tab(page, 'Webserver').click();
    await expect(page.locator('pre#command_Server-Status')).toHaveText('Failed to return valid result', { timeout: 15_000 });
    await expect(page.locator('#pills-Webserver iframe')).toHaveCount(0);
  } finally {
    inPlayer('rm', '-f', CURL);
  }
  for (const q of ['?key=fpp-tests-none', '']) {
    expect(await (await request.get(`/troubleshootingHelper.php${q}`)).text()).toBe('Unknown Command');
  }
});

test("a Diagnostic Report's command output is not served as a page", async ({ request }) => {
  // It runs every command as root, and takes minutes.
  const r = await request.get('/troubleshootingText.php');
  expect(r.status()).toBe(404);
  expect(await r.text()).not.toContain('Troubleshooting Commands');
});
