import { test, expect } from './fixtures';
import type { APIRequestContext, Page } from '@playwright/test';

// Recurring Tasks' Test Run and the look at what a task last wrote: Test Run
// runs the row as it is on the page, saved or not, and shows what the command
// answered and what the task's filter made of it; the eye beside a task's
// status shows its Result Variable; and a task whose last run failed says so,
// with why.  fppd runs the tasks here; its URL command asks this player's own
// API.
//
// Coverage: no fix is behind these but the one marked.

const FILE = 'api/configfile/recurringtasks.json';
const VAR = 'fppTestsRun';
const URL_ARGS = ['http://127.0.0.1/api/fppd/version', 'GET', ''];

const task = (o: Record<string, unknown> = {}) => ({
  name: 'fpp-tests run', enabled: false, intervalMS: 3600000, type: 'command', preset: '', command: 'URL', args: URL_ARGS,
  resultVariable: VAR, persistResult: false, filterType: 'json', filterJsonPath: 'fppdAPI',
  filterBetweenStart: '', filterBetweenEnd: '', filterRegex: '', ...o,
});

let before: string | null = null;
test.beforeEach(async ({ request }) => {
  const r = await request.get(FILE);
  before = r.ok() ? await r.text() : null;
});
test.afterEach(async ({ request }) => {
  await request.post(FILE, { data: Buffer.from(before ?? '[]') });
  await request.post('api/fppd/recurringtasks', { data: { command: 'reload' } });
  await request.delete(`api/variables/${VAR}`);
});

async function open(page: Page, request: APIRequestContext, tasks: object[]) {
  expect((await request.post(FILE, { data: Buffer.from(JSON.stringify(tasks)) })).ok()).toBe(true);
  expect((await request.post('api/fppd/recurringtasks', { data: { command: 'reload' } })).ok()).toBe(true);
  await page.goto('/recurringtasks.php');
  const rows = page.locator('#tblTasksBody > tr');
  await expect(rows).toHaveCount(tasks.length, { timeout: 15_000 });
  return rows;
}
const testRun = (row: any) => row.locator('input[value="Test Run"]:visible');
const dialog = (page: Page, title: string) => page.locator('.modal.show', { hasText: title });
const value = async (request: APIRequestContext) => (await (await request.get('api/variables')).json())[VAR]?.value;

test('Test Run runs the row as it is on the page, and shows the answer and what the filter made of it', async ({ page, request }) => {
  const rows = await open(page, request, [task()]);
  // Changed on the page and not saved: this is what is tried out.
  await rows.nth(0).locator('.ptTmplFilterJsonPath').evaluate((e: HTMLInputElement) => { e.value = 'Status'; });
  await testRun(rows.nth(0)).click();
  const d = dialog(page, 'Test Run: fpp-tests run');
  await expect(d.locator('.testRunRaw')).toContainText('"fppdAPI":"v1"', { timeout: 15_000 });
  await expect(d.locator('.testRunFiltered')).toHaveText('OK');
  expect(await value(request)).toBe('OK');
  await expect(testRun(rows.nth(0))).toBeEnabled();
  await d.locator('button', { hasText: 'Close' }).click();
  await expect(d).toHaveCount(0);
  await expect(rows.nth(0).locator('.ptTmplStatus')).toContainText('OK @ ');
  // Trying it out saves nothing.
  expect((await (await request.get(FILE)).json())[0].filterJsonPath).toBe('fppdAPI');

  // The eye shows what the Variable holds now, and since when.
  await rows.nth(0).locator('.ptTmplViewVar').click();
  const v = dialog(page, VAR);
  await expect(v.locator('pre')).toHaveText('OK');
  await expect(v).toContainText(/Last updated: \d+[sm] ago/);
});

test('a Test Run that fails says why, there and in the task\'s status, and leaves the Variable alone', async ({ page, request }) => {
  await request.post(`api/variables/${VAR}?persist=false`, { data: 'kept', headers: { 'Content-Type': 'text/plain' } });
  const rows = await open(page, request, [task({ filterType: 'regex', filterRegex: '(' })]);
  await testRun(rows.nth(0)).click();
  const d = dialog(page, 'Test Run: fpp-tests run');
  await expect(d).toContainText('Error:', { timeout: 15_000 });
  const why = (await d.locator('.text-danger').innerText()).replace(/^Error:\s*/, '');
  expect(why.length).toBeGreaterThan(3);
  await expect(d.locator('.testRunRaw')).toHaveCount(0);
  const status = rows.nth(0).locator('.ptTmplStatus');
  await expect(status).toContainText('Error @ ');
  await expect(status).toHaveClass(/text-danger/);
  await expect(status).toHaveAttribute('title', why);
  expect(await value(request)).toBe('kept');
});

test('what a command answers is shown as text, and a Test Run fppd does not take is reported', async ({ page, request }) => {
  const rows = await open(page, request, [task()]);
  const html = '<img src=x onerror="window.fppTestsRan=1">';
  let answer: any = { json: { ok: true, raw: html, filtered: html } };
  await page.route((u) => u.pathname.endsWith('/api/fppd/recurringtasks'), (r) =>
    r.request().method() === 'POST' ? r.fulfill(answer) : r.fallback());
  await testRun(rows.nth(0)).click();
  const d = dialog(page, 'Test Run: fpp-tests run');
  await expect(d.locator('.testRunRaw')).toHaveText(html);
  await expect(d.locator('.testRunFiltered')).toHaveText(html);
  await d.locator('button', { hasText: 'Close' }).click();
  await expect(d).toHaveCount(0);

  answer = { json: { ok: false, error: html, note: html } };
  await testRun(rows.nth(0)).click();
  await expect(d.locator('.text-danger')).toContainText(html);
  await expect(d.locator('.text-muted')).toHaveText(html);
  await d.locator('button', { hasText: 'Close' }).click();
  await expect(d).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).fppTestsRan)).toBeUndefined();

  answer = { status: 500, body: 'no' };
  await testRun(rows.nth(0)).click();
  await expect(page.locator('#dialogOKPopup')).toContainText('api/fppd/recurringtasks call failed');
  await expect(testRun(rows.nth(0))).toBeEnabled();
});

test('Test Run with no command chosen says so and runs nothing; a Command Preset has none to press', async ({ page, request }) => {
  const said: string[] = [];
  const posts: string[] = [];
  page.on('dialog', (d) => { said.push(d.message()); return d.accept(); });
  const rows = await open(page, request, [task({ type: 'preset', command: '', args: [], resultVariable: '' })]);
  page.on('request', (r) => { if (r.method() === 'POST' && r.url().includes('/api/fppd/recurringtasks')) posts.push(r.url()); });
  await expect(testRun(rows.nth(0))).toHaveCount(0);
  await rows.nth(0).locator('.ptTmplType').selectOption('command');
  await testRun(rows.nth(0)).click();
  await expect.poll(() => said).toEqual(['Select an FPP Command first.']);
  expect(posts).toEqual([]);
});

test('a save the player does not take is said, and is not followed by a reload', async ({ page, request }) => {
  const said: string[] = [];
  page.on('dialog', (d) => { said.push(d.message()); return d.accept(); });
  const rows = await open(page, request, [task()]);
  await page.route((u) => u.pathname.endsWith('/api/configfile/recurringtasks.json'), (r) =>
    r.request().method() === 'POST' ? r.fulfill({ json: { Status: 'Error', Message: 'fpp-tests' } }) : r.fallback());
  const reloads: string[] = [];
  page.on('request', (r) => { if (r.method() === 'POST' && r.url().includes('/api/fppd/recurringtasks')) reloads.push(r.url()); });
  await rows.nth(0).locator('.ptTmplName').fill('fpp-tests renamed');
  await page.locator('button', { hasText: /^Save$/ }).click();
  await expect.poll(() => said).toEqual(['Error saving recurring tasks!']);
  expect(reloads).toEqual([]);
  await expect(page.locator('.jGrowl-message', { hasText: 'saved' })).toHaveCount(0);
  await expect(rows.nth(0).locator('.ptTmplName')).toHaveValue('fpp-tests renamed');
});

// The Variable's Copy to Clipboard, with and without navigator.clipboard,
// which a page only has over HTTPS or on localhost: not on a player opened by
// its address, as nearly all are.  js/fpp.js's CopyTextToClipboard() is for
// that; this button calls navigator.clipboard itself.
for (const secure of [true, false]) {
  test(`the Result Variable is copied ${secure ? 'where the browser has a clipboard for the page (the control)' : 'on a page opened over plain HTTP'}`, async ({ page, request }) => {
    if (!secure) test.fail(true, 'fpp bug: navigator.clipboard is undefined over plain HTTP, and the button does nothing');
    await page.addInitScript((has) => {
      const w = window as any;
      Object.defineProperty(Navigator.prototype, 'clipboard', {
        get: () => (has ? { writeText: (t: string) => { w.fppTestsCopied = t; return Promise.resolve(); } } : undefined), configurable: true,
      });
      const real = document.execCommand.bind(document);
      document.execCommand = (cmd: string, ...rest: any[]) => {
        if (cmd !== 'copy') return real(cmd, ...rest);
        w.fppTestsCopied = (document.querySelector('textarea[readonly]') as HTMLTextAreaElement | null)?.value;
        return true;
      };
    }, secure);
    await request.post(`api/variables/${VAR}?persist=false`, { data: 'copy me', headers: { 'Content-Type': 'text/plain' } });
    const rows = await open(page, request, [task()]);
    await rows.nth(0).locator('.ptTmplViewVar').click();
    const v = dialog(page, VAR);
    await expect(v.locator('pre')).toHaveText('copy me');
    await v.locator('button', { hasText: 'Copy to Clipboard' }).click();
    await expect.poll(() => page.evaluate(() => (window as any).fppTestsCopied), { timeout: 5_000 }).toBe('copy me');
  });
}
