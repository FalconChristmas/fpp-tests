import { test, expect } from './fixtures';
import type { Locator, Page } from '@playwright/test';
import { LOCAL, fppSystem, openMultiSyncPage } from './multisync-page';

// Controls a screen reader can name: each one here had no label, no text
// and no title, so it was announced as just "checkbox" or "button".  The
// accessible name is what assistive technology reads out (Playwright
// computes it the way the browser's accessibility tree does).

test("the status page's playlist controls have names", async ({ page }) => {
  // Regression: b0516eb33 (the Repeat checkbox), 8996bb271 (the remote's
  // volume slider).  The "Repeat:" beside the checkbox is a span, not a
  // label for it.  (8996bb271 also titled #playlistSelect, but Bootstrap's
  // tooltip moves a title out of the way and names only an element with no
  // text of its own, which a select with options has: it has no name.)
  // No status after the page as served (it carries one), so nothing
  // switches the mode back once the test has set it, below.
  await page.routeWebSocket('**/fppdws', () => {});
  await page.route('**/api/system/status**', (route) => route.abort());
  await page.route('**/api/fppd/status**', (route) => route.abort());
  await page.goto('/index.php');
  // Soft, so each commit's half is reported.
  await expect.soft(page.locator('#chkRepeat'), 'b0516eb33').toHaveAccessibleName('Repeat');
  // The control: a control that always had a name.
  await expect(page.locator('#slider')).toHaveAccessibleName('VolumeSlider');

  // The remote's slider shows in remote mode only: the page set up as the
  // status handler does for a remote (fppd's mode 8).
  await page.evaluate(() => (window as any).SetupUIForMode(8));
  await expect(page.locator('#remoteVolumeSlider')).toBeVisible();
  await expect(page.locator('#remoteVolumeSlider'), '8996bb271').toHaveAccessibleName('remoteVolumeSlider');
});

test('a checkbox setting and its help icon have names', async ({ page }) => {
  // Regression: b0516eb33 (the checkbox PrintSettingCheckbox() writes; its
  // description is a separate column, not a label), 1858b4025 (the help
  // icon PrintToolTip() writes had no alt).
  await page.goto('/settings.php');
  const box = page.locator('input[type="checkbox"]#MultiSyncEnabled');
  await expect(box).toBeVisible();
  // Soft, so each commit's half is reported.
  await expect.soft(box, 'b0516eb33').toHaveAccessibleName('MultiSyncEnabled');
  // Regression: fpp f13bb3a6b.  The alt ran the setting's name into the
  // words: "MultiSyncEnabledhelp icon".
  await expect(page.locator('#MultiSyncEnabled_img'), '1858b4025, f13bb3a6b').toHaveAccessibleName('MultiSyncEnabled help icon');
});

test('a form control named only by its title keeps that name, and follows a new title', async ({ page }) => {
  // Regression: fpp 3c69a03a1.  SetupToolTips() hands each title to
  // Bootstrap's tooltip, which takes the attribute away and names only an
  // element with no text of its own; a select's options are text, so
  // #playlistSelect, whose title was its only name, had none.
  await page.goto('/index.php');
  const select = page.locator('#playlistSelect');
  await expect(select).toBeVisible();
  await expect(select).toHaveAccessibleName('playlistSelect');
  // A page that retitles the control and sets the tooltips up again (as
  // pages do after changing their markup) renames it too.
  await page.evaluate(() => {
    document.getElementById('playlistSelect')!.setAttribute('title', 'fpp-tests retitled');
    (window as any).SetupToolTips();
  });
  await expect(select).toHaveAccessibleName('fpp-tests retitled');
  // The control: a control with a label of its own keeps it.
  await expect(page.locator('#chkRepeat')).toHaveAccessibleName('Repeat');
});

test("the footer's FPPD start/stop button is named by what it says", async ({ page }) => {
  // Regression: fpp 9c80e609b.  An aria-label="DaemonControl" (from
  // 9fa9c425b, for the button as served, empty) overrode the "Start FPPD" /
  // "Stop FPPD" fpp.js writes into it: a screen reader heard
  // "DaemonControl".
  await page.goto('/index.php');
  const button = page.locator('#btnDaemonControl');
  await expect(button).toHaveText(/^(Start|Stop) FPPD$/);
  await expect(button).toHaveAccessibleName((await button.textContent())!.trim());
});

// The controls on show in `where` that have no name.
async function unnamed(where: Locator): Promise<string[]> {
  const out: string[] = [];
  for (const c of await where.locator('input:not([type=hidden]):visible, select:visible, button:visible').all()) {
    const name = await c.evaluate((e: HTMLInputElement) => (e.getAttribute('aria-label') || e.title || [...(e.labels ?? [])].map((l) => l.innerText).join('')
      || (e.tagName === 'BUTTON' ? e.innerText : '') || (['button', 'submit'].includes(e.type) ? e.value : '')).trim());
    if (!name) out.push(await c.evaluate((e) => e.outerHTML.slice(0, 120)));
  }
  return out;
}

test.describe('controls of the show pages', () => {
  test.use({ hasTouch: true });
  // Regression: 93317c115c (FPP issue 3467).  None of these had a name: a screen
  // reader read a row of the schedule as "edit, edit, combo box".

  test("the playlist editor's buttons have names", async ({ page, request }) => {
    const name = 'fpp-tests-names';
    const r = await request.post(`/api/playlist/${name}`, { data: { name, version: 4, desc: '', repeat: 0, loopCount: 0, leadIn: [], leadOut: [],
      playlistInfo: {}, mainPlaylist: [{ type: 'pause', enabled: 1, playOnce: 0, duration: 30 }] } });
    expect(r.ok(), await r.text()).toBe(true);
    try {
      await page.goto(`/playlists.php?playlist=${name}`);
      for (const [button, says] of [['.playlistEditorBackButton', 'Back to the list of playlists'], ['.editPlaylistBtn', 'Edit Playlist Details'],
        ['.playlistSelectModeBtn', 'Select Mode']]) {
        await expect.soft(page.locator(button)).toHaveAccessibleName(says);
      }
      // Names only, no tooltips: after a tap one would stay over the dialog
      // the button opens, or over the list of playlists.
      await page.locator('.editPlaylistBtn').tap();
      await expect(page.locator('#EditPlaylistDetailsDialog')).toBeVisible();
      await expect.soft(page.locator('.tooltip')).toHaveCount(0);
      await page.locator('#EditPlaylistDetailsDialog').getByRole('button', { name: 'Close' }).last().click();
      await expect(page.locator('#EditPlaylistDetailsDialog')).toBeHidden();
      await page.locator('.playlistEditorBackButton').tap();
      await expect(page.locator('.playlistEditorBackButton')).toBeHidden();
      await expect(page.locator('.tooltip')).toHaveCount(0);
    } finally {
      await request.delete(`/api/playlist/${name}`);
    }
  });

  test('every field of a new schedule row has a name', async ({ page }) => {
    await page.goto('/scheduler.php');
    await page.locator('button[onclick="AddScheduleEntry();"]:visible').first().click();
    const row = page.locator('#tblScheduleBody tr.rowScheduleDetails').last();
    await expect(row.locator('.schStartTime')).toHaveAccessibleName('Start Time');
    await row.locator('.schDay').selectOption('Day Mask');
    await expect(row.locator('.maskThursday')).toHaveAccessibleName('Thursday');
    expect(await unnamed(row)).toEqual([]);
    await row.locator('.schType').selectOption('command');
    await expect(row.locator('.cmdTmplCommand')).toBeVisible();
    expect(await unnamed(row)).toEqual([]);
  });

  test('every field of a new command preset has a name', async ({ page }) => {
    await page.goto('/commandPresets.php');
    await page.locator('button[onclick="AddCommand();"]:visible').first().click();
    const row = page.locator('#tblCommandsBody > tr').last();
    await expect(row.locator('.cmdTmplName')).toBeVisible();
    expect(await unnamed(row)).toEqual([]);
  });

  for (const [url, id, entry] of [['/scheduler.php', '#schedulerMobileActions', 'Calendar View'],
    ['/commandPresets.php', '#commandPresetsMobileActions', 'Clear Selection']]) {
    test(`the "..." button of ${url} on a phone has a name and opens its menu`, async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(url);
      await expect(page.locator(id)).toBeVisible();
      await expect.soft(page.locator(id)).toHaveAccessibleName('More actions');
      // Named by a title, it would get a tooltip in place of the menu.
      await page.locator(id).tap();
      await expect(page.locator(`${id} + .dropdown-menu`).getByText(entry)).toBeVisible();
    });
  }

  test("the MultiSync page's check boxes, filters and action have names", async ({ page }) => {
    await openMultiSyncPage(page, { systems: [fppSystem(LOCAL, 'fpp-tests-here'), fppSystem('192.0.2.14', 'fpp-tests-<b>"there"')] });
    const table = page.locator('#fppSystemsTable');
    await expect(table.locator('.bootstrap-table-filter-control-hostname')).toHaveAccessibleName('Filter by Hostname');
    await expect(page.locator('#fppSystems tr.systemRow[data-ip="192.0.2.14"] .remoteCheckbox')).toHaveAccessibleName('Select fpp-tests-<b>"there"');
    expect(await unnamed(table)).toEqual([]);
    await expect(page.locator('#multiAction')).toHaveAccessibleName('Action for selected systems');
  });

  test("Display Testing's sliders and fields have names", async ({ page }) => {
    await page.goto('/testing.php');
    const names = { testModeEnabled: 'Enable Test Mode', dmxTestEnabled: 'Enable Test Mode', multisyncEnabled: 'Multisync', testModeCycleMS: 'Update Interval (ms)', testModeRGBCustomPattern: 'Custom Pattern',
      testModeRGBCycleCustomPattern: 'Custom Pattern', testModeColorR: 'Red', testModeColorG: 'Green', testModeColorB: 'Blue',
      testModeColorW: 'White', testModeColorS: 'Channel Data Value', testModeChaseSize: 'Chase Size', dmxMultisyncEnabled: 'Multisync' };
    for (const [id, name] of Object.entries(names)) await expect.soft(page.locator(`#${id}`)).toHaveAttribute('aria-label', name);
    await page.locator('#tab-dmx-tab').click();
    await expect(page.locator('.dmxSlider').first()).toHaveAccessibleName('Channel 1');
    await expect(page.locator('.dmxValueInput').first()).toHaveAccessibleName('Channel 1');
  });
});

test('Tab through the header does not stop at the unseen link that clears the restart notice', async ({ page }: { page: Page }) => {
  // Regression: 09425302ad (FPP issue 3467).  A 5 x 5 px see-through link took
  // the focus, and Enter on it cleared the restart and reboot flags.
  await page.goto('/about.php');
  const stops: string[] = [];
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press('Tab');
    stops.push(await page.evaluate(() => document.activeElement!.outerHTML.replace(/\s+/g, ' ').slice(0, 150)));
  }
  expect(stops.filter((s) => s.includes('ClearRestartFlag'))).toEqual([]);
  // The control: those are the header's stops, past where the link is.
  expect(stops.some((s) => s.includes('DisplayHelp') || s.includes('nav-link')), stops.join('\n')).toBe(true);
});
