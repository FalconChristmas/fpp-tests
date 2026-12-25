import { test, expect } from './fixtures';
import type { APIRequestContext, Page } from '@playwright/test';
import { failApi } from './fail-api';

// The mark beside Set Variable's Expression (DebounceValidateExpression() in
// fpp.js): fppd is asked whether what is typed can be worked out.  A command
// with an expression that can't be does nothing when the show runs it, and
// the mark is the only warning before then.
// (command-editor.spec.ts has the tick, and the warning for plain text.)

const PRESETS = 'api/configfile/commandPresets.json';
const INSTANT = 'api/configfile/instantCommand.json';
const isCheck = (u: URL) => u.pathname === '/api/variables' && u.searchParams.has('validateExpression');

async function keep(request: APIRequestContext, path: string) {
  const r = await request.get(path);
  return r.ok() ? await r.text() : null;
}
async function put(request: APIRequestContext, path: string, body: unknown) {
  const r = await request.post(path, { data: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) });
  expect(r.ok(), await r.text()).toBe(true);
}

let saved: Record<string, string | null> = {};
test.beforeEach(async ({ request }) => {
  saved = { [PRESETS]: await keep(request, PRESETS), [INSTANT]: await keep(request, INSTANT) };
  await put(request, INSTANT, { command: 'Set Variable', args: ['fppTestsCheck', 'Expression', '', '1', '0', '100', '', 'false'] });
});
test.afterEach(async ({ request }) => {
  for (const [path, body] of Object.entries(saved)) await put(request, path, body ?? '{}');
});

async function openDialog(page: Page) {
  await page.goto('/index.php');
  const presets = page.waitForResponse((r) => r.url().includes('commandPresets.json'));
  await page.locator('button', { hasText: 'Run FPP Command' }).click();
  await presets;
  const expr = page.locator('#tblCommandEditor .arg_expression');
  await expect(expr).toBeVisible({ timeout: 15_000 });
  return { expr, icon: page.locator('#tblCommandEditor .expressionValidIcon i') };
}

test('an expression fppd cannot work out gets a cross, a mended one a tick, an empty one nothing', async ({ page }) => {
  const { expr, icon } = await openDialog(page);
  await expr.fill('=1+');
  await expect(icon).toHaveClass(/fa-times/);
  await expect(icon).toHaveAttribute('title', 'Invalid expression');
  await expr.fill('=1+2');
  await expect(icon).toHaveClass(/fa-check/);
  await expr.fill('');
  await expect(icon).toHaveCount(0);
});

test('with fppd not answering, the mark says it could not be checked, not that it is right or wrong', async ({ page }) => {
  const { expr, icon } = await openDialog(page);
  await failApi(page, isCheck, 500);
  await expr.fill('=1+2');
  await expect(icon).toHaveClass(/fa-question/);
  await expect(icon).toHaveAttribute('title', 'Could not validate');
});

test('a slow answer about earlier text does not replace the mark for what is there now', async ({ page }) => {
  const { expr, icon } = await openDialog(page);
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let asked!: () => void;
  const first = new Promise<void>((r) => { asked = r; });
  await page.route((u) => isCheck(u) && u.searchParams.get('validateExpression') === '=1+', async (route) => {
    asked();
    await held;
    await route.fallback();
  });
  await expr.fill('=1+');
  await first;
  await expr.fill('=1+2');
  await expect(icon).toHaveClass(/fa-check/);

  const late = page.waitForResponse((r) => isCheck(new URL(r.url())) && new URL(r.url()).searchParams.get('validateExpression') === '=1+');
  release();
  expect(await (await late).json(), 'the late answer is a cross').toMatchObject({ valid: false });
  // jQuery counts a request out of $.active only after its handlers have run.
  await page.waitForFunction(() => (window as any).jQuery.active === 0);
  await expect(icon).toHaveClass(/fa-check/);
});
