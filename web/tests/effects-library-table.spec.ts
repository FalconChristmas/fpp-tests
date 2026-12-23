import { test, expect } from './fixtures';
import { container, inPlayer } from './container';

// The Effects page's library table: the effects (and sequences) on the
// player, sortable and filterable by name, each with a Start button that
// asks fppd to run it.  fppd's running effects are the receiving end.

test.skip(!container, 'puts effects in the run-web.sh container\'s media');

const MEDIA = '/home/fpp/media';
const NAMES = ['fpp-tests-fx-b', 'fpp-tests-fx-a', 'fpp-tests-fx-c'];

test.beforeEach(() => {
  for (const n of NAMES) {
    inPlayer('python3', '-c', `import struct
frames = b"".join(bytes([i % 250 + 1] * 3) for i in range(40))
open("${MEDIA}/effects/${n}.eseq", "wb").write(b"ESEQ" + struct.pack("<B3xIII", 1, 3, 1, 3) + frames)`);
  }
});
test.afterEach(async ({ request }) => {
  await request.post('/api/command', { data: { command: 'Effects Stop', args: [] } });
  inPlayer('rm', '-f', ...NAMES.map((n) => `${MEDIA}/effects/${n}.eseq`));
});

test('the library lists the effects sorted by name, sorts both ways and filters by name, and Start runs one', async ({ page, request }) => {
  // Feature: 96fcec338 ("fully remove tablesorter - replaced by
  // bootstrap-table").  The table's sorting and filtering moved from
  // tablesorter to Bootstrap Table.
  await page.goto('/effects.php');
  const names = () => page.locator('#tblEffectLibrary tbody tr td:first-child').allInnerTexts()
    .then((t) => t.map((s) => s.trim()).filter((s) => s.startsWith('fpp-tests-fx')));
  await expect.poll(names).toEqual(['fpp-tests-fx-a', 'fpp-tests-fx-b', 'fpp-tests-fx-c']);

  await page.locator('#tblEffectLibrary thead th[data-field="name"] .sortable').click();
  await expect.poll(names).toEqual(['fpp-tests-fx-c', 'fpp-tests-fx-b', 'fpp-tests-fx-a']);

  await page.locator('#tblEffectLibrary thead th[data-field="name"] .filter-control input').fill('fx-b');
  await expect.poll(names, { timeout: 10_000 }).toEqual(['fpp-tests-fx-b']);

  await page.locator('#tblEffectLibrary tbody tr', { hasText: 'fpp-tests-fx-b' }).locator('button', { hasText: 'Start' }).click();
  await page.locator('#StartEffectDialog #loopEffect').check();
  await page.locator('#StartEffectDialog button', { hasText: 'Start' }).click();
  await expect.poll(async () => ((await (await request.get('/api/fppd/effects')).json()).runningEffects ?? [])
    .map((e: any) => e.name), { timeout: 10_000 }).toContain('fpp-tests-fx-b');
});

test('the Start dialog asks for the start channel it was given', async ({ page, request }) => {
  // Regression: 66d585d49.  The page took one off what was typed, on top of
  // the one fppd takes off (StartEffect's startChannel - 1), so the effect ran
  // a channel early; asked for channel 1 it passed 0, which fppd reads as
  // "where the effect's file says".
  // Also guards 9d8ebb104 ("Allow eseq to run from UI"): the page compared the
  // type with 'ESEQ', so an .eseq went out as an FSEQ Effect Start.
  await page.goto('/effects.php');
  const row = page.locator('#tblEffectLibrary tbody tr', { hasText: 'fpp-tests-fx-a' });
  await row.locator('button', { hasText: 'Start' }).click();
  await page.locator('#StartEffectDialog #effectStartChannel').fill('10');
  await page.locator('#StartEffectDialog #loopEffect').check();
  const posted = page.waitForRequest((r) => new URL(r.url()).pathname === '/api/command' && r.method() === 'POST');
  await page.locator('#StartEffectDialog button', { hasText: 'Start' }).click();
  const body = (await posted).postDataJSON();
  expect(body.command).toBe('Effect Start');
  expect(body.args[0]).toBe('fpp-tests-fx-a');
  expect(body.args[1]).toBe(10);
  // The control: fppd took it and is running that effect.
  await expect.poll(async () => ((await (await request.get('/api/fppd/effects')).json()).runningEffects ?? [])
    .map((e: any) => e.name), { timeout: 10_000 }).toContain('fpp-tests-fx-a');
});

test.describe('a start that fails', () => {
  // fppd's answer to a start it could not make.
  test.use({ allowFailedRequests: [/^POST \/api\/command 500/] });

  test('an effect that cannot be started says so, and names the effect', async ({ page }) => {
    // Regression: fpp 755f734c1.  fppd answered "Effect Started" whether or not it
    // could open the file, so the page reported success.  The page's own error
    // message left the effect's name out.
    await page.goto('/effects.php');
    const row = page.locator('#tblEffectLibrary tbody tr', { hasText: 'fpp-tests-fx-a' });
    await expect(row).toHaveCount(1);
    inPlayer('rm', '-f', `${MEDIA}/effects/fpp-tests-fx-a.eseq`);
    await row.locator('button', { hasText: 'Start' }).click();
    await page.locator('#StartEffectDialog button', { hasText: 'Start' }).click();
    await expect(page.locator('#dialogOKPopup')).toContainText('Error starting effect fpp-tests-fx-a', { timeout: 10_000 });
    await expect(page.locator('.jGrowl-notification', { hasText: 'Effect Started' })).toHaveCount(0);
  });
});
