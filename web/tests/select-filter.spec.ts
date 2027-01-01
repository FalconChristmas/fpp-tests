import { test, expect } from './fixtures';
import type { APIRequestContext, Locator, Page } from '@playwright/test';

// A filter box for FPP's long dropdowns (www/js/fpp-select-filter.js): a
// single-choice <select> with 15 or more options opens a panel with a text box
// that narrows the list, in place of the browser's own list. The real <select>
// is never changed, so every page that reads it keeps working.

const panel = (page: Page) => page.locator('.fpp-select-filter');
const rows = (page: Page) => panel(page).locator('.fpp-select-filter-option');
const pad = (n: number) => String(n).padStart(3, '0');
const FILLER = (n: number) => Array.from({ length: n }, (_, i) => `Filler ${pad(i + 1)}`);

// 455 synthetic models, the size of a big show's list; Display Testing builds Model Name from it.
async function mockModels(page: Page, n = 455) {
  await page.route(/\/api\/models$/, (r) => r.fulfill({ json: Array.from({ length: n }, (_, i) => ({
    Name: `Synthetic Model ${pad(i + 1)}`, StartChannel: 1 + i * 150, ChannelCount: 150, StringCount: 1 })) }));
}
// A dropdown of our own on a quiet page: option labels in order, plus attributes.
// Fixed below FPP's header bar and above its content card (z-index): prepended
// to <body> it would sit under the header or the card, which intercept every
// click on it.
async function probeSelect(page: Page, labels: string[], attrs: Record<string, string> = {}) {
  await page.goto('/about.php');
  await page.evaluate(([labels, attrs]) => {
    const s = document.createElement('select'); s.id = 'probe';
    s.style.cssText = 'position: fixed; top: 200px; left: 24px; width: 220px; z-index: 500;';
    for (const [k, v] of Object.entries(attrs)) s.setAttribute(k, v);
    for (const l of labels) { const o = document.createElement('option'); o.value = l; o.textContent = l; s.append(o); }
    document.body.prepend(s);
  }, [labels, attrs] as const);
  return page.locator('#probe');
}

// The lists Edit Entry fills its dropdowns from, in the shapes a real player answers with
// (a list of names for sequences and media, a name-to-name map for Video Out).
async function mockEditEntryLists(page: Page) {
  const songs = (ext: string, n: number) => Array.from({ length: n }, (_, i) => `Song ${pad(i + 1)}.${ext}`);
  const videoOut: Record<string, string> = { '--Default--': '--Default--', 'HDMI-A-1': 'HDMI-A-1', 'HDMI-A-2': 'HDMI-A-2', Disabled: 'Disabled' };
  for (let i = 1; i <= 455; i++) videoOut[`Synthetic Model ${pad(i)}`] = `Synthetic Model ${pad(i)}`;
  await page.route(/\/api\/files\/sequences\?nameOnly=1/, (r) => r.fulfill({ json: songs('fseq', 158) }));
  await page.route(/\/api\/media(\?|$)/, (r) => r.fulfill({ json: songs('mp3', 155) }));
  await page.route(/\/api\/options\/PlaylistVideoOutput/, (r) => r.fulfill({ json: videoOut }));
  // Edit Entry asks for the picked sequence's header; with no such file the real answer would be a 404.
  await page.route(/\/api\/sequence\/[^/]+\/meta/, (r) => r.fulfill({ json: {
    Name: decodeURIComponent(new URL(r.request().url()).pathname.split('/')[3]),
    Version: '?.?', ID: '', StepTime: -1, NumFrames: -1, MaxChannel: -1, ChannelCount: -1 } }));
}

test('Model Name: open, narrow by every word in any case and order, pick; FPP\'s own handler runs and the real options are untouched', async ({ page }) => {
  await mockModels(page); await page.goto('/testing.php');
  const select = page.locator('#modelName');
  await expect(select.locator('option')).toHaveCount(457);                   // 455 models + the 2 built-in rows
  const before = await select.evaluate((s: HTMLSelectElement) => [...s.options].map((o) => `${o.value}|${o.text}`));
  await select.click();
  await expect(panel(page)).toBeVisible();
  await expect(panel(page).locator('.fpp-select-filter-input')).toBeFocused();
  await expect(rows(page)).toHaveCount(457);
  await panel(page).locator('.fpp-select-filter-input').fill('120 MODEL');
  await expect(rows(page)).toHaveText(['Synthetic Model 120']);
  await expect(panel(page).locator('.fpp-select-filter-count')).toHaveText('1 of 457');
  await rows(page).first().click();
  await expect(panel(page)).toBeHidden();
  await expect(select).toHaveValue('119');
  await expect(page.locator('#testModeStartChannel')).toHaveValue('17851');   // onChange=UpdateStartEndFromModel ran
  expect(await select.evaluate((s: HTMLSelectElement) => [...s.options].map((o) => `${o.value}|${o.text}`))).toEqual(before);
});

test('Esc and an outside click close with no change; the outside click is swallowed; a second press on the dropdown closes it', async ({ page }) => {
  const select = await probeSelect(page, FILLER(20));
  await page.evaluate(() => { const b = document.createElement('button'); b.id = 'trap'; b.style.cssText = 'position: fixed; top: 200px; left: 400px; z-index: 500;'; b.onclick = () => ((window as any).trapClicks = ((window as any).trapClicks ?? 0) + 1); b.textContent = 'trap'; document.body.prepend(b); });
  await select.click(); await expect(panel(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel(page)).toBeHidden(); await expect(select).toBeFocused(); await expect(select).toHaveValue('Filler 001');
  await select.click(); await page.locator('#trap').click();
  await expect(panel(page)).toBeHidden();
  expect(await page.evaluate(() => (window as any).trapClicks ?? 0)).toBe(0);
  await select.click(); await select.click();
  await expect(panel(page)).toBeHidden(); await expect(select).toBeFocused();   // the press was on the dropdown: focus stays there
});

test('a pick selects by index and fires input then change, bubbling; picking the current option fires nothing', async ({ page }) => {
  const select = await probeSelect(page, ['Same', ...FILLER(18), 'Same']);   // two options with one value
  await page.evaluate(() => { (window as any).seen = []; for (const t of ['input', 'change']) document.addEventListener(t, (e) => (window as any).seen.push(e.type)); });
  await select.click(); await rows(page).last().click();
  await expect(select).toHaveJSProperty('selectedIndex', 19);
  expect(await page.evaluate(() => (window as any).seen)).toEqual(['input', 'change']);
  await select.click(); await rows(page).last().click();                     // already selected
  expect(await page.evaluate(() => (window as any).seen)).toEqual(['input', 'change']);
  await expect(panel(page)).toBeHidden();
});

test('the panel\'s own scroll keeps it open; the page\'s scroll closes it', async ({ page }) => {
  const select = await probeSelect(page, FILLER(300));
  await page.evaluate(() => { document.body.style.minHeight = '3000px'; });
  await select.click();
  const list = panel(page).locator('.fpp-select-filter-list');
  await list.hover(); await page.mouse.wheel(0, 400);
  await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await expect(panel(page)).toBeVisible();
  const vp = page.viewportSize()!; await page.mouse.move(vp.width - 5, vp.height - 5); await page.mouse.wheel(0, 400);
  await expect(panel(page)).toBeHidden(); await expect(select).toBeFocused();
});

test('a press that only closed the panel swallows its own click and no other: nothing stays armed after one that is never released', async ({ page }) => {
  const select = await probeSelect(page, FILLER(20));
  await page.evaluate(() => { const b = document.createElement('button'); b.id = 'trap'; b.style.cssText = 'position: fixed; top: 200px; left: 400px; z-index: 500;'; b.onclick = () => ((window as any).trapClicks = ((window as any).trapClicks ?? 0) + 1); b.textContent = 'trap'; document.body.prepend(b); });
  const clicks = () => page.evaluate(() => (window as any).trapClicks ?? 0);
  // A context menu (on a Mac) or a scrollbar can take the release of a press, so no click ever follows it.
  const pressAway = async (button: number) => {
    await select.click(); await expect(panel(page)).toBeVisible();
    await page.evaluate((button) => document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button })), button);
    await expect(panel(page)).toBeHidden();
  };
  await pressAway(2);                                                         // a right-button press is not followed by a click,
  await page.evaluate(() => document.getElementById('trap')!.click());        // so a click made some other way is not its click
  expect(await clicks()).toBe(1);
  await pressAway(0);                                                         // never released:
  await page.locator('#trap').click();                                        // the next press ends the wait
  expect(await clicks()).toBe(2);
  await pressAway(0);
  await page.locator('#trap').focus(); await page.keyboard.press('Enter');    // and so does the next key
  expect(await clicks()).toBe(3);
});

test('the panel stays open while something that does not hold the dropdown scrolls, and closes when a scroller around the dropdown does', async ({ page }) => {
  const select = await probeSelect(page, FILLER(20));
  await page.evaluate(() => {
    const elsewhere = document.createElement('div'); elsewhere.id = 'elsewhere';
    elsewhere.style.cssText = 'position: fixed; top: 300px; left: 600px; width: 100px; height: 60px; overflow: auto; z-index: 500;';
    elsewhere.innerHTML = '<div style="height: 500px">x</div>';
    const around = document.createElement('div'); around.id = 'around';
    around.style.cssText = 'position: fixed; top: 400px; left: 24px; width: 300px; height: 80px; overflow: auto; z-index: 500;';
    around.innerHTML = '<div style="height: 500px"></div>';
    document.body.prepend(elsewhere, around);
    const probe = document.getElementById('probe')!; probe.style.position = 'static'; around.prepend(probe);
  });
  // Scrolls a scroller and answers once its scroll event has gone by, so whatever the page did about it is done.
  const scrolled = (id: string) => page.evaluate((id) => new Promise<void>((done) => {
    const el = document.getElementById(id)!; el.addEventListener('scroll', () => done(), { once: true }); el.scrollTop = 50;
  }), id);
  await select.click(); await expect(panel(page)).toBeVisible();
  await scrolled('elsewhere');
  await expect(panel(page)).toBeVisible();                                      // that did not move the dropdown
  await scrolled('around');
  await expect(panel(page)).toBeHidden(); await expect(select).toBeFocused();   // this did
});

test('keys that compose text, and editing shortcuts with a modifier, are left to the text box', async ({ page }) => {
  const select = await probeSelect(page, FILLER(20)); await select.click();
  const box = panel(page).locator('.fpp-select-filter-input');
  await box.fill('filler 0');
  const taken = await box.evaluate((el) => {
    const send = (init: KeyboardEventInit) => { const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }); el.dispatchEvent(e); return e.defaultPrevented; };
    return {
      composing: send({ key: 'Enter', isComposing: true }),        // the Enter that commits what an input method composed
      imeCode: send({ key: 'Enter', keyCode: 229 }),               // as Safari reports it, after the composition ended
      shiftHome: send({ key: 'Home', shiftKey: true }),
      ctrlEnd: send({ key: 'End', ctrlKey: true }),
      metaDown: send({ key: 'ArrowDown', metaKey: true }),         // Cmd+Down: the end of the text on a Mac
    };
  });
  expect(taken).toEqual({ composing: false, imeCode: false, shiftHome: false, ctrlEnd: false, metaDown: false });
  await expect(panel(page)).toBeVisible(); await expect(select).toHaveValue('Filler 001');   // nothing picked, nothing closed
});

test('a page that includes the script twice still gets one panel and one change per pick', async ({ page }) => {
  const select = await probeSelect(page, FILLER(20));
  await page.addScriptTag({ url: await page.evaluate(() => (document.querySelector('script[src*="fpp-select-filter"]') as HTMLScriptElement).src) });
  await page.evaluate(() => { (window as any).seen = []; document.addEventListener('change', (e) => (window as any).seen.push(e.type)); });
  await select.click(); await expect(panel(page)).toBeVisible(); await expect(panel(page)).toHaveCount(1);
  await rows(page).nth(3).click();
  expect(await page.evaluate(() => (window as any).seen)).toEqual(['change']);
});

test('typed text and labels are literal: regex and HTML characters match as text and never become markup', async ({ page }) => {
  const select = await probeSelect(page, ['Tree (Left) [old]', 'A <b>bold</b> & co', ...FILLER(18)]);
  await select.click();
  const box = panel(page).locator('.fpp-select-filter-input');
  await box.fill('(left');  await expect(rows(page)).toHaveText(['Tree (Left) [old]']);
  await box.fill('[old]');  await expect(rows(page)).toHaveText(['Tree (Left) [old]']);
  await box.fill('<b>');    await expect(rows(page)).toHaveText(['A <b>bold</b> & co']);
  await expect(panel(page).locator('b')).toHaveCount(0);                     // shown as text, never parsed
  await box.fill('\\');     await expect(rows(page)).toHaveCount(0);
});

test('a blank-label row stays visible and pickable; nothing chosen opens cleanly', async ({ page }) => {
  const select = await probeSelect(page, ['', ...FILLER(19)]);
  await select.evaluate((s: HTMLSelectElement) => { s.selectedIndex = -1; });
  await select.click();
  await expect(panel(page).locator('.fpp-select-filter-option.active')).toHaveCount(0);
  expect((await rows(page).first().boundingBox())!.height).toBeGreaterThan(16);
  await rows(page).first().click();
  await expect(select).toHaveJSProperty('selectedIndex', 0);
  await expect(select).toHaveValue('');
});

test('a window resize closes the panel, which would otherwise be left where the dropdown was', async ({ page }) => {
  const select = await probeSelect(page, FILLER(20));
  await select.click(); await expect(panel(page)).toBeVisible();
  await page.setViewportSize({ width: 1500, height: 900 });
  await expect(panel(page)).toBeHidden(); await expect(select).toBeFocused();
});

test('the current choice is highlighted and scrolled into view', async ({ page }) => {
  const select = await probeSelect(page, FILLER(300));
  await select.selectOption('Filler 250'); await select.click();
  const current = panel(page).locator('.fpp-select-filter-option.active');
  await expect(current).toHaveText('Filler 250'); await expect(current).toBeInViewport();
});

test('Space, Alt+ArrowDown and F4 open the panel on a focused dropdown; Esc closes it and returns focus', async ({ page }) => {
  for (const key of ['Space', 'Alt+ArrowDown', 'F4']) {
    const select = await probeSelect(page, FILLER(20)); await select.focus();
    await page.keyboard.press(key);
    await expect(panel(page)).toBeVisible();
    await expect(panel(page).locator('.fpp-select-filter-input')).toHaveValue('');   // the key that opened it types nothing
    await page.keyboard.press('Escape'); await expect(panel(page)).toBeHidden(); await expect(select).toBeFocused();
  }
});

test.describe('Model Name from the keyboard', () => {
  let select: Locator;
  let active: Locator;
  test.beforeEach(async ({ page }) => {
    await mockModels(page); await page.goto('/testing.php');
    select = page.locator('#modelName');
    active = panel(page).locator('.fpp-select-filter-option.active');
  });

  test('arrows, Home, End, PageDown and PageUp move the highlight; Enter picks it', async ({ page }) => {
    await select.click();
    await expect(active).toHaveText('-- All Local Channels --');
    await page.keyboard.press('ArrowDown'); await page.keyboard.press('ArrowDown');
    await expect(active).toHaveText('Synthetic Model 001');
    await page.keyboard.press('End');  await expect(active).toHaveText('Synthetic Model 455');
    await page.keyboard.press('Home'); await expect(active).toHaveText('-- All Local Channels --');
    // A page is the rows the list shows at once, less one.
    const page1 = await panel(page).locator('.fpp-select-filter-list').evaluate((l) => Math.floor(l.clientHeight / (l.querySelector('.fpp-select-filter-option') as HTMLElement).offsetHeight) - 1);
    await page.keyboard.press('PageDown');
    const at = await rows(page).evaluateAll((els) => els.findIndex((e) => e.classList.contains('active')));
    expect(at).toBe(page1);
    await page.keyboard.press('PageUp'); await expect(active).toHaveText('-- All Local Channels --');
    await page.keyboard.press('Home'); await page.keyboard.press('ArrowDown'); await page.keyboard.press('ArrowDown'); await page.keyboard.press('Enter');
    await expect(panel(page)).toBeHidden(); await expect(select).toHaveValue('0');
    await expect(page.locator('#testModeStartChannel')).toHaveValue('1');
  });

  test('typing highlights the first match; Enter picks it', async ({ page }) => {
    await select.click(); await panel(page).locator('.fpp-select-filter-input').fill('synthetic model 300');
    await expect(active).toHaveText('Synthetic Model 300');
    await page.keyboard.press('Enter'); await expect(select).toHaveValue('299');
  });

  test('Tab closes the panel with no change and focus moves on', async ({ page }) => {
    const was = await select.inputValue();
    await select.click(); await page.keyboard.press('Tab');
    await expect(panel(page)).toBeHidden(); await expect(select).toHaveValue(was); await expect(select).not.toBeFocused();
    await expect(page.locator('body')).not.toBeFocused();                          // on to the next control, not dropped
  });
});

// Saves a playlist with one "both" entry, opens it in Playlists and opens that entry's Edit dialog, with the
// long lists mocked as above and FPP's auto-match on.
async function openEditEntry(page: Page, request: APIRequestContext, name: string) {
  const saved = await request.post(`/api/playlist/${name}`, { data: { name, version: 4, desc: '', repeat: 0, loopCount: 0,
    leadIn: [], mainPlaylist: [{ type: 'both', enabled: 1, playOnce: 0, sequenceName: 'Song 001.fseq', mediaName: 'Song 001.mp3', videoOut: '--Default--' }],
    leadOut: [], playlistInfo: {} } });
  expect(saved.ok(), 'saving the playlist').toBe(true);
  await mockEditEntryLists(page); await page.goto('/playlists.php');
  await page.locator('.playlistCard h3', { hasText: new RegExp(`^${name}$`) }).click();
  await expect(page.locator('#playlistEditor')).toHaveClass(/hasPlaylistDetailsLoaded/);
  // The Lead In and Lead Out sections have placeholder rows too, so find the entry by its text.
  // A double-click only loads the form; selecting the row shows its Edit button, which opens the dialog.
  const entry = page.locator('.playlistEntriesBody tr', { hasText: 'Song 001.fseq' });
  await entry.click(); await entry.locator('.playlistRowEditButton').click();
  await expect(page.locator('.arg_sequenceName')).toBeVisible();
  await page.locator('#autoSelectMatches').setChecked(true);                   // FPP's auto-match, made explicit
}

test.describe('Edit Entry', () => {
  const NAME = 'fpp-tests-select-filter';
  let seq: Locator;
  let media: Locator;
  test.beforeEach(async ({ page, request }) => {
    await openEditEntry(page, request, NAME);
    seq = page.locator('.arg_sequenceName'); media = page.locator('.arg_mediaName');
  });
  test.afterEach(async ({ request }) => { await request.delete(`/api/playlist/${NAME}`); });

  test('the panel opens inside the dialog; picking a sequence makes FPP choose its media, with "Hide sequences already in playlist" on and off', async ({ page }) => {
    const nativeMedia = await media.locator('option').count();
    for (const hide of [false, true]) {
      await page.locator('#filterUsedSequences').setChecked(hide);
      await seq.click();
      // Inside the dialog: Bootstrap also puts `modal-open` on <body>, so match the class token exactly.
      await expect(panel(page).locator('xpath=ancestor::*[contains(concat(" ", normalize-space(@class), " "), " modal ")]')).toHaveCount(1);
      await panel(page).locator('.fpp-select-filter-input').fill(hide ? 'Song 100' : 'Song 042');
      await rows(page).first().click();
      await expect(seq).toHaveValue(hide ? 'Song 100.fseq' : 'Song 042.fseq');
      await expect(media).toHaveValue(hide ? 'Song 100.mp3' : 'Song 042.mp3');   // FPP's auto-match read the real options
    }
    expect(await media.locator('option').count()).toBe(nativeMedia);              // the real lists stay complete
    await page.locator('.arg_videoOut').click();                                  // Video Out (459) gets the panel too
    await expect(rows(page)).toHaveCount(459);
  });

  test('Esc closes only the panel, not the dialog; typing works in the dialog', async ({ page }) => {
    await seq.click(); await panel(page).locator('.fpp-select-filter-input').fill('Song 007');
    await expect(panel(page).locator('.fpp-select-filter-input')).toBeFocused();   // the dialog's focus trap leaves it alone
    await page.keyboard.press('Escape');
    await expect(panel(page)).toBeHidden();
    await expect(page.locator('.modal.show', { has: seq })).toHaveCount(1);        // Bootstrap takes `show` off at once when it hides a dialog
    await expect(seq).toBeVisible();
  });

  test('a press on the panel\'s count line does not take the focus from the box: Esc then still closes only the panel, not the dialog', async ({ page }) => {
    await seq.click(); await expect(panel(page).locator('.fpp-select-filter-input')).toBeFocused();
    await panel(page).locator('.fpp-select-filter-count').click();
    await expect(panel(page).locator('.fpp-select-filter-input')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(panel(page)).toBeHidden();
    await expect(page.locator('.modal.show', { has: seq })).toHaveCount(1);
    await expect(seq).toBeVisible();
  });
});

test('options refilled while the panel is open: the new ones are shown and the typed text is kept', async ({ page }) => {
  const select = await probeSelect(page, ['alpha one', ...FILLER(19)]); await select.click();
  await panel(page).locator('.fpp-select-filter-input').fill('alpha');
  await select.evaluate((s: HTMLSelectElement) => { s.replaceChildren(...['beta', 'alpha two', 'alpha three', ...Array(17).fill('x')].map((t) => new Option(t, t))); });
  await expect(rows(page)).toHaveText(['alpha two', 'alpha three']);
  await expect(panel(page).locator('.fpp-select-filter-input')).toHaveValue('alpha');
});

test('a dropdown that leaves the page while its panel is open takes the panel with it, with no page error', async ({ page }) => {
  const select = await probeSelect(page, FILLER(20)); await select.click(); await expect(panel(page)).toBeVisible();
  await select.evaluate((s: HTMLElement) => s.remove());                          // the fixtures fail a test on an uncaught page error
  await expect(panel(page)).toBeHidden();
});

test.describe('placement', () => {
  const inside = async (page: Page, width: number, height: number) => {
    const box = (await panel(page).boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0); expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width); expect(box.y + box.height).toBeLessThanOrEqual(height);
  };

  test('a 300-character label and a dropdown at the bottom of a short window keep the panel inside the window', async ({ page }) => {
    await page.setViewportSize({ width: 1000, height: 500 });
    const select = await probeSelect(page, ['L'.repeat(300), ...FILLER(20)]);
    await select.evaluate((s: HTMLElement) => Object.assign(s.style, { top: 'auto', bottom: '10px', left: '20px', width: '150px' }));
    await select.click();
    await inside(page, 1000, 500);
  });

  test('a dropdown at the right edge of the window: the panel slides left to stay inside it', async ({ page }) => {
    await page.setViewportSize({ width: 1000, height: 700 });
    const select = await probeSelect(page, ['A label that is wider than the dropdown it belongs to', ...FILLER(20)]);
    await select.evaluate((s: HTMLElement) => Object.assign(s.style, { left: 'auto', right: '10px', width: '150px' }));
    await select.click();
    await inside(page, 1000, 700);
  });

  test('a window too short for the list on either side: the list shrinks and the panel stays inside the window', async ({ page }) => {
    await page.setViewportSize({ width: 1000, height: 400 });
    const select = await probeSelect(page, FILLER(300));
    await select.evaluate((s: HTMLElement) => Object.assign(s.style, { top: '160px' }));   // in the middle of the window
    await select.click();
    await inside(page, 1000, 400);
    await expect(rows(page).first()).toBeInViewport();
  });

  test('room for a few rows below the dropdown is enough: it opens below even when there is more room above', async ({ page }) => {
    await page.setViewportSize({ width: 1000, height: 720 });
    const select = await probeSelect(page, FILLER(300));
    await select.evaluate((s: HTMLElement) => Object.assign(s.style, { top: '400px' }));   // about 275 px below it and 390 above
    await select.click();
    const box = (await select.boundingBox())!, shown = (await panel(page).boundingBox())!;
    expect(shown.y).toBeGreaterThanOrEqual(box.y + box.height - 1);                          // under it, not over it
    await inside(page, 1000, 720);
    await expect(rows(page).first()).toBeInViewport();
  });

  test('a panel above its dropdown stays against it as typing shortens the list', async ({ page }) => {
    await page.setViewportSize({ width: 1000, height: 500 });
    const select = await probeSelect(page, FILLER(300));
    await select.evaluate((s: HTMLElement) => Object.assign(s.style, { top: 'auto', bottom: '10px' }));
    await select.click();
    const gap = async () => { const p = (await panel(page).boundingBox())!; return Math.abs((await select.boundingBox())!.y - (p.y + p.height)); };
    expect(await gap()).toBeLessThanOrEqual(1);
    await panel(page).locator('.fpp-select-filter-input').fill('Filler 001');
    await expect(rows(page)).toHaveCount(1);
    expect(await gap()).toBeLessThanOrEqual(1);
  });
});

test('command editor: FPP\'s own Type and text bar and the panel work together on one model picker', async ({ page }) => {
  // The model picker of the "Effect Start" command gets FPP's Type and text bar (commandEditor.php: ldEnhanceOverlayPickers).
  await page.route(/\/api\/models\?simple=true/, (r) => r.fulfill({ json: Array.from({ length: 120 }, (_, i) => `Synthetic Model ${pad(i + 1)}`) }));
  await page.goto('/commandPresets.php');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await page.locator('#tblCommandsBody tr .cmdTmplCommand').first().selectOption('Effect Start');
  const picker = page.locator('.ldOverlayFilter + select');                       // FPP puts its bar directly before the picker
  await expect(picker).toBeVisible();
  await page.locator('.ldTypeFilter').selectOption('all');
  const all = await picker.locator('option').allTextContents();
  await picker.click(); await expect(rows(page)).toHaveText(all);                  // the panel lists what the real picker holds
  await page.keyboard.press('Escape');
  await expect(panel(page)).toBeHidden();
  await page.locator('.ldSearchFilter').fill('model 1');                           // FPP's own box rewrites the picker's options (about 21 left)
  const narrowed = await picker.locator('option').allTextContents();
  expect(narrowed.length).toBeGreaterThanOrEqual(15); expect(narrowed.length).toBeLessThan(all.length);
  await picker.click(); await expect(rows(page)).toHaveText(narrowed);             // and the panel follows
  await panel(page).locator('.fpp-select-filter-input').fill('model 115'); await rows(page).first().click();
  await expect(picker.locator('option:checked')).toHaveText('Synthetic Model 115');
});

// Press a dropdown as a mouse does, with synthetic events (so the script must not depend on isTrusted):
// a pointerdown, then a cancelable mousedown. Reports whether the mousedown's default ended up cancelled
// (the browser's own list suppressed) and whether a panel appeared.
async function pressed(select: Locator, init: { button?: number; shiftKey?: boolean } = {}, pointerType = 'mouse') {
  return select.evaluate((s, [init, pointerType]) => {
    s.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType, button: 0 }));
    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, ...init });
    s.dispatchEvent(down);
    return { prevented: down.defaultPrevented, panel: document.querySelector('.fpp-select-filter') !== null };
  }, [init, pointerType] as const);
}

test.describe('which dropdowns get the panel', () => {
  const left = { prevented: false, panel: false };

  test('the threshold is exactly 15 options', async ({ page }) => {
    expect(await pressed(await probeSelect(page, FILLER(14)))).toEqual(left);
    expect(await pressed(await probeSelect(page, FILLER(15)))).toEqual({ prevented: true, panel: true });
  });

  test('left alone: opted out, multiple, a list box, disabled; a right-button press, a Shift press, a touch press', async ({ page }) => {
    for (const attrs of [{ 'data-fpp-filter': 'off' }, { multiple: '' }, { size: '4' }, { disabled: '' }]) {
      expect(await pressed(await probeSelect(page, FILLER(20), attrs)), JSON.stringify(attrs)).toEqual(left);
    }
    const select = await probeSelect(page, FILLER(20));
    expect(await pressed(select, { button: 2 })).toEqual(left);
    expect(await pressed(select, { shiftKey: true })).toEqual(left);
    expect(await pressed(select, {}, 'touch')).toEqual(left);
  });

  test('an error while opening leaves the browser\'s own list: the press is not cancelled and no panel is left', async ({ page }) => {
    const broken = await probeSelect(page, FILLER(20));
    await broken.evaluate((s) => Object.defineProperty(s, 'options', { get() { throw new Error('synthetic failure'); } }));
    expect(await pressed(broken)).toEqual(left);        // the fixtures fail the test on an uncaught page error
  });

  test('an error after the panel is on the page takes the half-built panel away and leaves the browser\'s own list', async ({ page }) => {
    const broken = await probeSelect(page, FILLER(20));
    await broken.evaluate((s) => { s.getBoundingClientRect = () => { throw new Error('synthetic failure'); }; });   // read when the panel is placed
    expect(await pressed(broken)).toEqual(left);
    await expect(panel(page)).toHaveCount(0);
  });

  test('only the default action is cancelled: a page\'s own press handler on the dropdown still runs', async ({ page }) => {
    const watched = await probeSelect(page, FILLER(20));
    await watched.evaluate((s) => s.addEventListener('mousedown', () => ((window as any).pageSawPress = true)));
    await watched.click(); await expect(panel(page)).toBeVisible();
    expect(await page.evaluate(() => (window as any).pageSawPress)).toBe(true);
  });
});

test.describe('names, groups, "No matches" and disabled options', () => {
  const input = (page: Page) => panel(page).locator('.fpp-select-filter-input');
  const active = (page: Page) => panel(page).locator('.fpp-select-filter-option.active');

  test('roles: a named combobox over a listbox of options; the current choice is selected, the highlight is the active descendant', async ({ page }) => {
    await mockModels(page); await page.goto('/testing.php'); await page.locator('#modelName').click();
    await expect(panel(page).getByRole('combobox', { name: /Model Name/ })).toBeVisible();   // named from the dropdown's label
    await expect(panel(page).getByRole('listbox')).toBeVisible();
    await expect(panel(page).getByRole('option', { name: 'Synthetic Model 120' })).toHaveAttribute('aria-selected', 'false');
    await expect(panel(page).getByRole('option').first()).toHaveAttribute('aria-selected', 'true');   // the current choice
    const id = await panel(page).getByRole('combobox').getAttribute('aria-activedescendant');
    await expect(active(page)).toHaveAttribute('id', id!);
    // The box says what it controls and that the list is open; the count is announced as it changes.
    await expect(input(page)).toHaveAttribute('aria-expanded', 'true');
    await expect(input(page)).toHaveAttribute('aria-controls', (await panel(page).getByRole('listbox').getAttribute('id'))!);
    await expect(panel(page).locator('.fpp-select-filter-count')).toHaveAttribute('role', 'status');
    // The highlight moves the active descendant; the choice stays where it was until one is made.
    await page.keyboard.press('ArrowDown');
    await expect(input(page)).toHaveAttribute('aria-activedescendant', (await active(page).getAttribute('id'))!);
    await expect(input(page)).not.toHaveAttribute('aria-activedescendant', id!);
    await expect(panel(page).getByRole('option').first()).toHaveAttribute('aria-selected', 'true');
    // Rows are not stops in the tab order.
    expect(await rows(page).evaluateAll((els) => els.every((e) => (e as HTMLElement).tabIndex === -1))).toBe(true);
  });

  test('the filter box is named like its dropdown: aria-labelledby, aria-label, its label (also one around it), its title, else "Filter"', async ({ page }) => {
    const cases: { name: string; attrs?: Record<string, string>; setup?: string; want: string }[] = [
      { name: 'nothing', want: 'Filter' },
      { name: 'title', attrs: { title: 'Song list' }, want: 'Song list' },
      { name: 'aria-label', attrs: { 'aria-label': 'Pick a song', title: 'ignored' }, want: 'Pick a song' },
      { name: 'label for', setup: 'const l = document.createElement("label"); l.htmlFor = "probe"; l.textContent = "  Song:  "; document.body.prepend(l);', want: 'Song:' },
      // A label around the dropdown would include every option's text if it were read whole.
      { name: 'label around', setup: 'const l = document.createElement("label"); l.append("Wrapped "); s.replaceWith(l); l.append(s);', want: 'Wrapped' },
      { name: 'aria-labelledby', attrs: { 'aria-labelledby': 'cap1 cap2' }, setup: 'for (const [id, t] of [["cap1", "First"], ["cap2", "second"]]) { const e = document.createElement("span"); e.id = id; e.textContent = t; document.body.prepend(e); }', want: 'First second' },
      { name: 'aria-label beats a label', attrs: { 'aria-label': 'From aria' }, setup: 'const l = document.createElement("label"); l.htmlFor = "probe"; l.textContent = "From label"; document.body.prepend(l);', want: 'From aria' },
    ];
    for (const c of cases) {
      const select = await probeSelect(page, FILLER(20), c.attrs);
      if (c.setup) await page.evaluate(`(() => { const s = document.getElementById("probe"); ${c.setup} })()`);
      await select.click();
      await expect(input(page), c.name).toHaveAttribute('aria-label', c.want);
      await expect(panel(page).getByRole('listbox', { name: c.want }), c.name).toBeVisible();    // the list carries the same name
    }
  });

  test('group headings appear only above groups that have matches; "No matches" shows with nothing to pick, and Enter then does nothing', async ({ page }) => {
    const select = await probeSelect(page, FILLER(20));
    await select.evaluate((s: HTMLSelectElement) => {
      s.innerHTML = '';
      for (const g of ['Group A', 'Group B']) {
        const og = document.createElement('optgroup'); og.label = g;
        for (let i = 1; i <= 10; i++) og.append(new Option(`${g[6]} item ${i}`));
        s.append(og);
      }
    });
    await select.click();
    await expect(panel(page).locator('.fpp-select-filter-group')).toHaveText(['Group A', 'Group B']);
    await expect(panel(page).locator('[role=group]')).toHaveCount(2);
    await expect(panel(page).locator('[role=group]').first()).toHaveAttribute('aria-labelledby', (await panel(page).locator('.fpp-select-filter-group').first().getAttribute('id'))!);
    await expect(rows(page)).toHaveCount(20);
    await input(page).fill('b item');
    await expect(panel(page).locator('.fpp-select-filter-group')).toHaveText(['Group B']);
    await expect(rows(page)).toHaveCount(10);
    // "No matches" continues on the same open panel, whose dropdown has 20 options.
    await expect(panel(page).locator('.fpp-select-filter-empty')).toBeHidden();
    await input(page).fill('zzzz');
    await expect(panel(page).locator('.fpp-select-filter-empty')).toHaveText('No matches');
    await expect(panel(page).locator('.fpp-select-filter-count')).toHaveText('0 of 20');
    await expect(panel(page).locator('.fpp-select-filter-group')).toHaveCount(0);
    await expect(input(page)).not.toHaveAttribute('aria-activedescendant', /./);
    await page.keyboard.press('Enter'); await expect(panel(page)).toBeVisible();
    await expect(select).toHaveValue('A item 1');
    // Clearing the box brings the rows, the headings and the highlight back.
    await input(page).fill('');
    await expect(panel(page).locator('.fpp-select-filter-empty')).toBeHidden();
    await expect(panel(page).locator('.fpp-select-filter-group')).toHaveText(['Group A', 'Group B']);
    await expect(active(page)).toHaveText('A item 1');
  });

  test('disabled options are shown, cannot be picked, and the arrow keys skip them', async ({ page }) => {
    const select = await probeSelect(page, FILLER(20));
    await select.evaluate((s: HTMLSelectElement) => { s.options[1].disabled = true; });
    await select.click();
    await expect(rows(page).nth(1)).toHaveText('Filler 002'); await expect(rows(page).nth(1)).toHaveAttribute('aria-disabled', 'true');
    await expect(rows(page).first()).not.toHaveAttribute('aria-disabled', /./);
    // Playwright will not click what is marked aria-disabled, but a person can: force it, as a real click.
    await rows(page).nth(1).click({ force: true });
    await expect(panel(page)).toBeVisible(); await expect(select).toHaveValue('Filler 001');      // a click on it does nothing
    await page.keyboard.press('ArrowDown');
    await expect(active(page)).toHaveText('Filler 003');                                         // skipped
    await page.keyboard.press('ArrowUp');
    await expect(active(page)).toHaveText('Filler 001');                                         // and skipped going back
    // Typing for it highlights nothing to pick, and Enter does nothing; its neighbours still work.
    await input(page).fill('Filler 002');
    await expect(rows(page)).toHaveText(['Filler 002']); await expect(active(page)).toHaveCount(0);
    await page.keyboard.press('Enter'); await expect(panel(page)).toBeVisible(); await expect(select).toHaveValue('Filler 001');
    await input(page).fill('Filler 00');
    await expect(active(page)).toHaveText('Filler 001');                                          // the first one that can be picked
  });

  test('a disabled row looks the same under the mouse: greyed, with no highlight and no shadow', async ({ page }) => {
    const select = await probeSelect(page, ['Choose…', ...FILLER(19)]);
    await select.evaluate((s: HTMLSelectElement) => { s.options[0].disabled = true; });          // the usual disabled placeholder
    await select.click();
    const look = () => rows(page).first().evaluate((e) => { const c = getComputedStyle(e); return [c.color, c.backgroundColor, c.boxShadow]; });
    const resting = await look();
    expect(resting[2]).toBe('none');
    await rows(page).first().hover();
    await expect.poll(look).toEqual(resting);
  });

  test('a dropdown whose current choice is disabled opens with nothing highlighted; the first arrow lands on an option that can be picked', async ({ page }) => {
    const select = await probeSelect(page, ['Choose…', ...FILLER(19)]);
    await select.evaluate((s: HTMLSelectElement) => { s.options[0].disabled = true; });          // the usual disabled placeholder
    await select.click();
    await expect(rows(page).first()).toHaveAttribute('aria-selected', 'true');                    // it is still the current choice
    await expect(active(page)).toHaveCount(0); await expect(input(page)).not.toHaveAttribute('aria-activedescendant', /./);
    await page.keyboard.press('Enter'); await expect(panel(page)).toBeVisible(); await expect(select).toHaveValue('Choose…');
    await page.keyboard.press('ArrowDown'); await expect(active(page)).toHaveText('Filler 001');
  });

  test('an option in a disabled group is disabled too', async ({ page }) => {
    const select = await probeSelect(page, FILLER(20));
    await select.evaluate((s: HTMLSelectElement) => {
      s.innerHTML = '';
      for (const [g, off] of [['Open', false], ['Closed', true]] as const) {
        const og = document.createElement('optgroup'); og.label = g; og.disabled = off;
        for (let i = 1; i <= 10; i++) og.append(new Option(`${g} ${i}`));
        s.append(og);
      }
    });
    await select.click();
    await expect(rows(page).filter({ hasText: /^Closed/ })).toHaveCount(10);
    expect(await rows(page).filter({ hasText: /^Closed/ }).evaluateAll((els) => els.every((e) => e.getAttribute('aria-disabled') === 'true'))).toBe(true);
    expect(await rows(page).filter({ hasText: /^Open/ }).evaluateAll((els) => els.some((e) => e.hasAttribute('aria-disabled')))).toBe(false);
    await page.keyboard.press('End'); await expect(active(page)).toHaveText('Open 10');         // End stops at the last one that can be picked
  });

  test('a press on the count line keeps the focus in the filter box, so keys still reach it (Esc closes only the panel)', async ({ page }) => {
    const select = await probeSelect(page, FILLER(20));
    await select.click(); await expect(input(page)).toBeFocused();
    await panel(page).locator('.fpp-select-filter-count').click();
    await expect(input(page)).toBeFocused();
    await page.keyboard.press('ArrowDown'); await expect(active(page)).toHaveText('Filler 002');
    await rows(page).nth(5).hover(); await page.mouse.down();                                   // a press on a row, held
    await expect(input(page)).toBeFocused(); await page.mouse.up();
    await expect(select).toHaveValue('Filler 006');
  });
});

test('Get Help lists the dropdown filter topic and opens its page', async ({ page }) => {
  // Same path as the MQTT topic in help-pages.spec.ts: a link under Specific Topics opens help/<topic>.php in the help dialog.
  await page.goto('/help.php');
  await page.waitForFunction(() => typeof (window as any).DisplayHelp === 'function');
  const loaded = page.waitForResponse((r) => new URL(r.url()).pathname === '/help/dropdown-filter.php');
  await page.locator('.pageContent a', { hasText: /Filtering\s+Long\s+Dropdowns/ }).click();
  expect((await loaded).status()).toBe(200);
  await expect(page.locator('#helpDialog.show')).toBeVisible();
  await expect(page.locator('#helpDialogText')).toContainText('type to narrow');
  // The opt-out is something plugin authors rely on, so the page has to say how.
  await expect(page.locator('#helpDialogText')).toContainText('data-fpp-filter="off"');
});

test('a list of 5,000 entries opens in under 250 ms', async ({ page }) => {
  // The press is dispatched synchronously, so this times the panel being built and laid out: about 55 ms on a laptop,
  // so the limit leaves room for a slow runner and still catches a layout per row (seconds).
  const select = await probeSelect(page, Array.from({ length: 5000 }, (_, i) => `Entry ${i}`));
  const ms = await select.evaluate((s) => {
    const t = performance.now();
    s.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, view: window }));
    document.querySelector('.fpp-select-filter')!.getBoundingClientRect();
    return performance.now() - t;
  });
  expect(ms).toBeLessThan(250);
});

// Census. Every long dropdown on a page gets a panel that works: for each page, the long dropdowns showing as it
// opens and then after each of its tabs is opened (and, where a page keeps its dropdowns behind a button or a
// dialog, after that) are each opened, typed into with the first word of their second option and closed with Esc.
// What it finds goes to the report as an attachment, so the pull request can say where the filter applies.
type Found = { where: string; control: string; caption: string; options: number; named: string };
type Long = { at: number; control: string; caption: string; options: number; first: string; second: string };

// The dropdowns on show that the filter applies to; each gets a data-census mark to find it by.
const longDropdowns = (page: Page): Promise<Long[]> => page.evaluate(() => {
  const out: Long[] = [];
  document.querySelectorAll('select').forEach((s, at) => {
    if (s.multiple || s.size > 1 || s.disabled || s.dataset.fppFilter === 'off' || s.options.length < 15) return;
    const box = s.getBoundingClientRect();
    if (!box.width || !box.height || getComputedStyle(s).visibility === 'hidden') return;
    s.setAttribute('data-census', String(at));
    // What a person calls it: its label, or else the first cell of its table row (FPP lays most forms out that way).
    const cell = s.closest('tr')?.cells[0];
    const caption = (s.labels?.[0]?.textContent || (cell && !cell.contains(s) ? cell.textContent : '') || '').replace(/\s+/g, ' ').trim().slice(0, 40);
    out.push({ at, control: s.id || s.name || s.className.trim().split(/\s+/)[0] || `select ${at}`, caption, options: s.options.length,
      first: s.options[0]?.label ?? '', second: s.options[1]?.label ?? '' });
  });
  return out;
});

async function examine(page: Page, where: string, found: Found[], seen: Set<string>) {
  // The lists are filled by requests after the page loads: wait until what shows has stopped changing.
  let last = '', steady = 0, now: Long[] = [];
  await expect.poll(async () => {
    now = await longDropdowns(page); const key = JSON.stringify(now);
    steady = key === last ? steady + 1 : 0; last = key;
    return steady;
  }, { intervals: [200], timeout: 15_000, message: `${where}: the dropdowns on show kept changing` }).toBeGreaterThanOrEqual(2);
  for (const d of now) {
    // FPP refills one dropdown for another purpose (Edit Entry's "arg" rows change with the entry type), so the
    // same element with other options is another list.
    const key = `${d.at}:${d.control}:${d.options}:${d.first}:${d.second}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const what = `${where}: ${d.control} (${d.options} options)`;
    const select = page.locator(`select[data-census="${d.at}"]`);
    await select.scrollIntoViewIfNeeded();
    await select.click();
    await expect(panel(page), `${what} opens the panel`).toBeVisible();
    const box = panel(page).locator('.fpp-select-filter-input');
    const named = (await box.getAttribute('aria-label')) ?? '';
    const word = (d.second || d.first).trim().split(/\s+/)[0] ?? '';
    if (word) {
      await box.fill(word);
      await expect(rows(page).first(), `${what}: typing "${word}" leaves a row`).toBeVisible();
    }
    await page.keyboard.press('Escape');
    await expect(panel(page), `${what}: Esc closes it`).toBeHidden();
    found.push({ where, control: d.control, caption: d.caption, options: d.options, named });
  }
}

// The dropdowns these pages keep behind a button or in a dialog: reached the way a person reaches them.
const CENSUS_REVEAL: Record<string, (page: Page, request: APIRequestContext, found: Found[], seen: Set<string>) => Promise<void>> = {
  // A new row of the schedule table has the day dropdown, and the sequence or command one its type shows.
  scheduler: async (page, _request, found, seen) => {
    await page.locator('button[onclick*="AddScheduleEntry()"]').click();
    for (const type of ['playlist', 'sequence', 'command']) {
      await page.locator('select.schType:visible').last().selectOption(type);
      await examine(page, `scheduler › a new schedule row › ${type}`, found, seen);
    }
  },
  // Edit Entry shows other dropdowns for other entry types.
  playlists: async (page, request, found, seen) => {
    await openEditEntry(page, request, 'fpp-tests-select-filter-census');
    const types = await page.locator('#pe_type option').evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value));
    for (const type of types) {
      await page.locator('#pe_type').selectOption(type);
      await examine(page, `playlists › Edit Entry › ${type}`, found, seen);
    }
  },
};
// Pages with no long dropdown today are here too, so one added later is checked at once.
const CENSUS_PAGES = ['index', 'playlists', 'testing', 'settings', 'scheduler', 'channeloutputs', 'channelinputs', 'plugins',
  'multisync', 'commandPresets', 'gpio', 'outputprocessors', 'recurringtasks', 'variables', 'packages', 'pixeloverlaymodels',
  'backup', 'filemanager', 'proxies', 'troubleshooting', 'networkconfig'];

test.describe('census: every long dropdown on a page gets a panel that works', () => {
  test.beforeEach(async ({ request }) => { await request.put('/api/settings/uiLevel', { data: '3' }); });
  test.afterEach(async ({ request }) => {
    await request.put('/api/settings/uiLevel', { data: '0' });
    await request.delete('/api/playlist/fpp-tests-select-filter-census');
  });

  for (const name of CENSUS_PAGES) {
    test(`${name}.php`, async ({ page, request }, testInfo) => {
      // Edit Entry alone has 12 entry types to go through: 9 s on an idle machine, past 30 s on a busy one.
      test.setTimeout(90_000);
      const found: Found[] = [], seen = new Set<string>();
      await mockModels(page); await mockEditEntryLists(page);
      await page.goto(`/${name}.php`);
      await examine(page, name, found, seen);
      const tabs = page.locator('[data-bs-toggle="tab"], [data-bs-toggle="pill"], .ui-tabs-anchor');
      for (let i = 0, n = await tabs.count(); i < n; i++) {
        const tab = tabs.nth(i);
        if (!(await tab.isVisible())) continue;
        const label = ((await tab.innerText()).trim() || (await tab.getAttribute('id')) || `tab ${i}`).replace(/\s+/g, ' ');
        await tab.click();
        await examine(page, `${name} › ${label}`, found, seen);
      }
      await CENSUS_REVEAL[name]?.(page, request, found, seen);
      await testInfo.attach('census', { body: JSON.stringify(found, null, 1), contentType: 'application/json' });
    });
  }
});
