import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';

// What the Plugin Manager shows of a plugin's privacy disclosure
// (js/fpp-privacy-lights.js) besides the colours, which
// plugin-privacy-lights-rules covers: which way each light went when an
// update changes the disclosure, a part the author left out, and a chip
// opening "Full disclosure" at its line.  Run on plugins.php, which loads it.

const NONE = { sends: [], collects: [], sensors: [], remoteAccess: 'none', systemChanges: [], closedCode: false };
const HOST = { what: 'show status', why: 'to display it', to: 'https://api.example.com' };

async function open(page: Page) {
  await page.goto('/plugins.php');
  await page.waitForFunction(() => !!(window as any).FPPPluginPrivacy);
}

// Puts the strip (and what $from to $to changed) into the page, as the
// changed-disclosure dialog does.
async function show(page: Page, to: unknown, from?: unknown, compact = false) {
  await page.evaluate(([t, f, c]) => {
    const P = (window as any).FPPPluginPrivacy;
    const r = P.evaluate(t);
    const was = f ? P.evaluate(f) : null;
    document.getElementById('fppTestsPrivacy')?.remove();
    const div = document.createElement('div');
    div.id = 'fppTestsPrivacy';
    // Over the page's own header, as a dialog is.
    div.style.cssText = 'position: fixed; inset: 0; z-index: 99999; overflow: auto; background: white';
    div.innerHTML = c ? P.stripHtml(r, { compact: true })
      : P.headlineHtml(r) + (was ? P.changesSummaryHtml(was, r) : '')
        + P.stripHtml(r, { prefix: 'fpptests', from: was }) + P.detailsHtml(r, { prefix: 'fpptests' });
    document.body.prepend(div);
    P.bind('fppTestsPrivacy');
  }, [to, from ?? null, compact] as const);
  return page.locator('#fppTestsPrivacy');
}

test('a changed disclosure says of each light whether it got better, worse or only changed, worst first', async ({ page }) => {
  await open(page);
  const from = {
    ...NONE,
    sends: [{ ...HOST, alwaysOn: true }],            // red, then amber
    remoteAccess: 'none',                            // green, then red
    systemChanges: [{ kind: 'service', what: 'one' }], // amber, then amber with another line
    closedCode: false,                               // then left out
  };
  const { closedCode, ...rest } = from;
  const to = { ...rest, sends: [HOST], remoteAccess: 'internet-open', systemChanges: [{ kind: 'service', what: 'two' }] };
  const box = await show(page, to, from);
  const arrows = await box.locator('.pluginPrivacyChip').evaluateAll((chips) => Object.fromEntries(chips.map((c) =>
    [(c as HTMLElement).dataset.target!.replace('fpptests-fd-', ''), c.querySelector('i[title]')?.getAttribute('title') ?? ''])));
  expect(arrows).toEqual({ send: 'Improved', collect: '', camera: '', remote: 'Worse than before', system: 'Changed', code: 'Changed' });

  const said = (await box.locator(':scope > ul').first().locator('li').allInnerTexts());
  expect(said, 'one line for each light that changed').toHaveLength(4);
  expect(said[0], 'what got worse is not first').toContain('internet');
  expect(said[3], 'what got better is not last').toMatch(/\(improved\)$/);
  expect(said.filter((s) => s.includes('(improved)'))).toHaveLength(1);
  expect(said.filter((s) => /: still .*, the details changed$/.test(s)), 'the same finding with other details').toHaveLength(1);
});

test('a part of the disclosure the author left out is shown as not disclosed, not as clear', async ({ page }) => {
  await open(page);
  const { sends, ...noSends } = NONE;
  let box = await show(page, noSends);
  const icon = (id: string) => box.locator(`[data-target="fpptests-fd-${id}"] i`).first();
  await expect(icon('send'), 'an empty ring').toHaveClass(/far fa-circle .*text-secondary/);
  await expect(icon('collect'), 'the control: a declared one').toHaveClass(/fas fa-circle .*text-success-emphasis/);

  // On the plugin's card: a question mark, and the same for all six where nothing is known.
  box = await show(page, noSends, undefined, true);
  await expect(box.locator('i.fa-circle-question')).toHaveCount(1);
  await expect(box.locator('i.fa-circle')).toHaveCount(5);
  await expect(box.locator('i.fa-circle-question')).toHaveAttribute('title', /./);
});

test('tapping a light opens the full disclosure at its line', async ({ page }) => {
  await open(page);
  const box = await show(page, { ...NONE, sends: [HOST], systemChanges: [{ kind: 'service', what: 'fpp-tests service' }] });
  const line = box.locator('#fpptests-fd-system');
  await expect(line, 'the control: closed to begin with').toBeHidden();
  await box.locator('[data-target="fpptests-fd-system"]').click();
  await expect(line).toBeVisible();
  await expect(line).toBeInViewport();
  await expect(line).toContainText(/fpp-tests service/i);
  // Bound once however often the dialog is drawn: a second tap leaves it open.
  await box.locator('[data-target="fpptests-fd-system"]').click();
  await expect(line).toBeVisible();
});
