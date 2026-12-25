import { test, expect } from './fixtures';
import type { APIRequestContext, Page } from '@playwright/test';
import { container } from './container';

// The FPP Commands Help page's command tester: a command and its arguments
// typed in are run by fppd, and what it answered is shown.  The command here
// sets the volume, which fppd can then be asked for.

test.skip(!container, 'changes the volume of the player run-web.sh serves');

const volume = async (request: APIRequestContext) => Number(await (await request.get('/api/fppd/volume?simple=true')).text());

let before = 0;
test.beforeEach(async ({ request }) => {
  before = await volume(request);
  expect(before, 'the volume').toBeGreaterThanOrEqual(0);
});
test.afterEach(async ({ request }) => {
  await request.post('/api/command/Volume%20Set', { data: [String(before)] });
});

// The alerts the page shows, each closed.
async function open(page: Page) {
  const alerts: string[] = [];
  page.on('dialog', (d) => { alerts.push(d.message()); void d.accept(); });
  await page.goto('/commandhelp.php');
  await expect(page.locator('#commands .commandRow').first()).toBeAttached({ timeout: 15_000 });
  await page.locator('#endpoints .inputCommandName').fill('Volume Set');
  return alerts;
}
const run = (page: Page, method: string) => page.locator(`#endpoints input[type="button"][value="${method}"]`).click();
const answer = (page: Page) => page.locator('#endpoints .testDataTD.preResponse');

test('GET runs the command with its arguments and shows the answer, or says that it failed', async ({ page, request }) => {
  const to = before === 41 ? 42 : 41;
  const alerts = await open(page);
  await page.locator('#endpoints .inputArgs').fill(String(to));
  await run(page, 'GET');
  await expect(answer(page)).toContainText(`GET /api/command/Volume Set/${to}`);
  await expect(answer(page)).toContainText(/Volume Set$/);
  await expect.poll(() => volume(request)).toBe(to);
  expect(alerts).toEqual([]);

  await page.route((u) => u.pathname.startsWith('/api/command/'), (r) => r.fulfill({ status: 500, body: 'no' }));
  await run(page, 'GET');
  await expect.poll(() => alerts).toEqual([`Error GET-ing /api/command/Volume Set/${to}`]);
});

test('POST runs the command with the arguments in its data and shows the answer', async ({ page, request }) => {
  test.fail(true, "the tester asks jQuery for JSON, and fppd answers a command's result as text: it runs, and is said to have failed (www/api/commandhelp.php)");
  const to = before === 43 ? 44 : 43;
  const alerts = await open(page);
  await page.locator('#endpoints .inputPostData').fill(`["${to}"]`);
  await run(page, 'POST');
  await expect.poll(() => volume(request), { message: 'the control: the command ran' }).toBe(to);
  expect(alerts).toEqual([]);
  await expect(answer(page)).toContainText('POST /api/command/Volume Set');
});
