import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container, inPlayer } from './container';
import { keepingFile } from './privacy-helpers';
import { putFile } from './settings-file';
import { modalSettled } from './dialogs';

// Pages that show saved commands while fppd, which has the list of commands,
// does not answer: it is restarting, or too slow.  The suite's fppd keeps
// running; the page gets 503 for the list, as from Apache, for as long as the
// test says.  What is not checked: a real fppd that is stopped or hangs.

test.skip(!container, 'writes config files in the run-web.sh container');

const CONFIG = '/home/fpp/media/config';
const MISSING = 'fpp-tests Missing Plugin Command';
const command = (name: string, cmd: string, args: string[]) =>
  ({ name, command: cmd, args, multisyncCommand: false, multisyncHosts: '', presetSlot: 0 });

async function standIn(page: Page) {
  const fppd = { away: true, asked: 0 };
  await page.route(/\/api\/commands(\?|$)/, (route) => {
    fppd.asked++;
    return fppd.away ? route.fulfill({ status: 503, body: 'Service Unavailable' }) : route.continue();
  });
  return fppd;
}

// What Edit says while the list is missing.  Closes it.
async function refusesEdit(page: Page) {
  const refused = page.locator('.modal.show', { hasText: 'the list of commands is not loaded' });
  await expect(refused).toBeVisible();
  await refused.locator('button').first().click();
  await expect(refused).toHaveCount(0);
}

test('Command Presets calls no command unavailable until it has the list', async ({ page }) => {
  // Regression: da8ee3122.  Without the list every preset was reported as
  // using a command that is not available, and that stayed when fppd was back.
  await keepingFile(`${CONFIG}/commandPresets.json`, async () => {
    putFile(`${CONFIG}/commandPresets.json`, JSON.stringify({ commands: [
      command('fpp-tests-ok', 'Set Variable', ['fppTests', '1']), command('fpp-tests-missing', MISSING, ['a', 'b']),
    ] }));
    const fppd = await standIn(page);
    await page.goto('/commandPresets.php');
    const rows = page.locator('#tblCommandsBody > tr');
    await expect(rows).toHaveCount(2);
    const [ok, missing] = [rows.nth(0), rows.nth(1)];
    const shown = (row: typeof ok) => row.locator('select.cmdTmplCommand option:checked');
    await expect(shown(ok)).toHaveText('Set Variable');
    await expect(shown(missing)).toHaveText(MISSING);
    await expect(page.locator('#commandPresetsWarning')).toBeEmpty();
    await expect(page.locator('.commandPresetInvalidCommand')).toHaveCount(0);
    // The editor would be empty, and accepting it would empty the preset.
    await ok.locator('input[value="Edit"]').click();
    await refusesEdit(page);
    // Not saved yet, and a row that has no command yet.
    await ok.locator('input.cmdTmplName').fill('fpp-tests-renamed');
    await page.locator('button[onclick^="AddCommand"]').click();
    await expect(rows).toHaveCount(3);

    fppd.away = false;
    await expect(page.locator('#commandPresetsWarning li')).toHaveText([`fpp-tests-missing - Command: ${MISSING}`]);
    await expect(shown(missing)).toHaveText(`${MISSING} (unavailable)`);
    await expect(missing).toHaveClass(/commandPresetInvalidCommand/);
    await expect(shown(ok)).toHaveText('Set Variable');
    await expect(ok).not.toHaveClass(/commandPresetInvalidCommand/);
    await expect(ok.locator('input.cmdTmplName')).toHaveValue('fpp-tests-renamed');
    for (const i of [0, 1, 2]) {
      await expect(rows.nth(i).locator('select.cmdTmplCommand option[value="All Lights Off"]')).toHaveCount(1);
    }
    expect(await page.evaluate(() => {
      const w = window as any;
      return w.$('#tblCommandsBody > tr').slice(0, 2).toArray()
        .map((r: Element) => w.GetNamedCommandTemplateData(w.$(r))).map((c: any) => [c.name, c.command, c.args]);
    })).toEqual([
      ['fpp-tests-renamed', 'Set Variable', ['fppTests', '1']], ['fpp-tests-missing', MISSING, ['a', 'b']],
    ]);
  });
});

test('Scheduler calls no command unavailable until it has the list, and Save keeps each one', async ({ page, request }) => {
  // Regression: da8ee3122.  The same rows on another page.  Save stored '' for
  // a command that is not in the list, or that Scheduler does not offer.
  const entries = [['Set Variable', ['fppTests', '1']], [MISSING, ['a', 'b']], ['Start Playlist', ['fpp-tests-none', 'false', 'false']]] as const;
  try {
    await keepingFile(`${CONFIG}/schedule.json`, async () => {
      // Not enabled: a save makes fppd read the schedule.
      putFile(`${CONFIG}/schedule.json`, JSON.stringify(entries.map(([cmd, args]) => ({
        enabled: 0, playlist: '', command: cmd, args, multisyncCommand: false, multisyncHosts: '',
        day: 7, startTime: '10:00:00', startTimeOffset: 0, endTime: '10:00:00', endTimeOffset: 0, repeat: 0,
        startDate: '2026-01-01', endDate: '2099-12-31', stopType: 0,
      }))));
      const fppd = await standIn(page);
      await page.goto('/scheduler.php');
      const pickers = page.locator('#tblScheduleBody select.cmdTmplCommand');
      await expect(pickers).toHaveCount(3);
      const save = async () => {
        const saved = page.waitForRequest((r) => r.method() === 'POST' && new URL(r.url()).pathname === '/api/schedule');
        const read = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/schedule/reload');
        await page.evaluate(() => (window as any).SaveSchedule());
        await read;
        return JSON.parse((await saved).postData()!).map((e: any) => [e.command, e.args]);
      };
      for (const [i, [cmd]] of entries.entries()) {
        await expect(pickers.nth(i).locator('option:checked')).toHaveText(cmd);
        await expect(pickers.nth(i), 'marked as a wrong value').not.toHaveClass(/inputWarning/);
      }
      expect(await save()).toEqual(entries);

      fppd.away = false;
      await expect(pickers.nth(0).locator('option[value="All Lights Off"]')).toHaveCount(1);
      await expect(pickers.nth(0).locator('option:checked')).toHaveText('Set Variable');
      await expect(pickers.nth(1).locator('option:checked')).toHaveText(`${MISSING} (unavailable)`);
      await expect(pickers.nth(2).locator('option:checked')).toHaveText('Start Playlist');
      // Marked as it is when the list was there at once.
      await expect(pickers.nth(1)).toHaveClass(/inputWarning/);
      await expect(pickers.nth(0)).not.toHaveClass(/inputWarning/);
      await expect(pickers.nth(2)).not.toHaveClass(/inputWarning/);
      // Scheduler doesn't offer this one: a playlist is scheduled directly.
      await expect(pickers.nth(0).locator('option[value="Start Playlist"]')).toHaveCount(0);
      expect(await save()).toEqual(entries);
    });
  } finally {
    await request.post('/api/schedule/reload');
  }
});

test('Recurring Tasks calls no command unavailable until it has the list, and keeps each one', async ({ page }) => {
  // Regression: da8ee3122.  The same rows on a third page.
  const task = (name: string, cmd: string, args: string[]) => ({
    name, enabled: false, intervalMS: 60000, type: 'command', preset: '', command: cmd, args, resultVariable: '', persistResult: false });
  const tasks = [task('fpp-tests-ok', 'Set Variable', ['fppTests', '1']), task('fpp-tests-missing', MISSING, ['a', 'b'])];
  await keepingFile(`${CONFIG}/recurringtasks.json`, async () => {
    putFile(`${CONFIG}/recurringtasks.json`, JSON.stringify(tasks));
    const fppd = await standIn(page);
    await page.goto('/recurringtasks.php');
    const rows = page.locator('#tblTasksBody > tr');
    await expect(rows).toHaveCount(2);
    const shown = (i: number) => rows.nth(i).locator('select.cmdTmplCommand option:checked');
    const data = () => page.evaluate(() => {
      const w = window as any;
      return w.$('#tblTasksBody > tr').toArray().map((r: Element) => w.GetTaskRowData(w.$(r))).map((t: any) => [t.name, t.command, t.args]);
    });
    const kept = tasks.map((t) => [t.name, t.command, t.args]);
    await expect(shown(0)).toHaveText('Set Variable');
    await expect(shown(1)).toHaveText(MISSING);
    await expect(page.locator('.commandPresetInvalidCommand')).toHaveCount(0);
    expect(await data()).toEqual(kept);
    await rows.nth(0).locator('.ptTmplCommandTd input[value="Edit"]').click();
    await refusesEdit(page);

    fppd.away = false;
    await expect(shown(1)).toHaveText(`${MISSING} (unavailable)`);
    await expect(shown(0)).toHaveText('Set Variable');
    expect(await data()).toEqual(kept);
  });
});

test('the command editor saves and runs nothing while no command is chosen', async ({ page }) => {
  // Regression: da8ee3122, a472af98b (Run Now).  For a command this player doesn't have the editor
  // opens with none chosen.  Accept Changes then emptied the preset, and Save
  // Preset, without the list, the one picked in the Run FPP Command dialog.
  const presets = { commands: [command('fpp-tests-missing', MISSING, ['a', 'b']), command('fpp-tests-ok', 'Set Variable', ['fppTests', '1'])] };
  await keepingFile(`${CONFIG}/commandPresets.json`, async () => {
    putFile(`${CONFIG}/commandPresets.json`, JSON.stringify(presets));
    const fppd = await standIn(page);
    fppd.away = false;
    const editor = page.locator('#commandEditorPopup');
    const growl = page.locator('#jGrowl', { hasText: 'No command selected' });
    await page.goto('/commandPresets.php');
    const row = page.locator('#tblCommandsBody > tr').first();
    await row.locator('input[value="Edit"]').click();
    await expect(editor.locator('#btnSaveEditorCommand')).toHaveValue('Accept Changes');
    await expect(editor.locator('#editorCommand option').first()).toBeAttached();
    await modalSettled(page, 'commandEditorPopup');
    await editor.locator('#btnSaveEditorCommand').click();
    await expect(growl).toBeVisible();
    await expect(editor).toBeVisible();
    await editor.locator('#btnCancelCommandEditor').click();
    await expect(editor).toBeHidden();
    await expect(row.locator('select.cmdTmplCommand option:checked')).toHaveText(`${MISSING} (unavailable)`);
    expect(await page.evaluate(() => (window as any).GetCommandTemplateData(document.querySelector('#tblCommandsBody > tr')))).toMatchObject({ command: MISSING, args: ['a', 'b'] });

    fppd.away = true;
    const posted: string[] = [];
    page.on('request', (r) => { if (r.method() === 'POST') posted.push(new URL(r.url()).pathname); });
    await page.goto('/index.php');
    await page.locator('button', { hasText: 'Run FPP Command' }).click();
    await editor.locator('#presetNames').selectOption('fpp-tests-ok');
    await modalSettled(page, 'commandEditorPopup');
    await editor.locator('#btnSaveDirectEditorCommand').click();
    await expect(growl).toBeVisible();
    await editor.locator('input[value="Run Now"]').click();
    await expect(growl.locator('.jGrowl-message')).toHaveCount(2);
    await page.waitForFunction(() => (window as any).jQuery.active === 0);
    expect(posted.filter((p) => p.includes('commandPresets') || p === '/api/command')).toEqual([]);
    expect(JSON.parse(inPlayer('cat', `${CONFIG}/commandPresets.json`))).toEqual(presets);
  });
});

test('the playlist editor does not open an FPP Command entry without the list, and does once it is there', async ({ page, request }) => {
  // Regression: da8ee3122.  Edit, and Save with the entry selected,
  // threw an error.
  const name = 'fpp-tests-no-list';
  const fppd = await standIn(page);
  expect((await request.post(`/api/playlist/${name}`, { data: { name, version: 4, desc: '', repeat: 0, loopCount: 0, leadIn: [], leadOut: [], playlistInfo: {},
    mainPlaylist: [{ type: 'command', enabled: 1, playOnce: 0, command: 'Set Variable', args: ['fppTests', 'Value', '5'] }] } })).ok()).toBe(true);
  try {
    await page.goto('/playlists.php');
    await page.locator('.playlistCard h3', { hasText: new RegExp(`^${name}$`) }).click();
    await expect(page.locator('#playlistEditor')).toHaveClass(/hasPlaylistDetailsLoaded/);
    const edit = page.locator('.playlistRowEditButton').first();
    await edit.click();
    await refusesEdit(page);
    await expect(page.locator('#playlistEntryProperties')).toBeHidden();
    // Save fills that form in from the selected entry, and threw there too.
    await page.getByRole('button', { name: 'Save Playlist' }).click();
    await expect(page.locator('#jGrowl')).toContainText('Playlist Saved');
    await expect(page.locator('.modal.show')).toHaveCount(0);

    fppd.away = false;
    await edit.click();
    await expect(page.locator('#playlistEntryOptions_arg_1')).toHaveValue('Set Variable');
    await expect(page.locator('#playlistEntryCommandOptions_arg_1')).toHaveValue('fppTests');
  } finally {
    await request.delete(`/api/playlist/${name}`);
  }
});

test('a key binding keeps the arguments of its command when it is saved without the list', async ({ page, request }) => {
  // Regression: e915c837d.  The arguments are drawn from the command's
  // entry in the list.  Without it none were drawn, and Save wrote none.
  // The same for a command this player doesn't have, with the list or not.
  const binding = { key: 'Ctrl+Alt+7', action: 'command', command: 'Set Variable', args: ['fppTests', 'Value', '5'] };
  const missing = { key: 'Ctrl+Alt+8', action: 'command', command: MISSING, args: ['a', 'b'] };
  const fppd = await standIn(page);
  let saved: unknown = null;
  await page.route('**/api/settings/keyBindings', (route) => {
    if (route.request().method() !== 'PUT') return route.continue();
    saved = JSON.parse(route.request().postData() ?? 'null');
    return route.fulfill({ json: { status: 'OK' } });
  });
  await page.route(/\/settings-ui\.php/, async (route) => {
    const r = await route.fetch();
    await route.fulfill({ response: r, body: `<script>settings.keyBindings = ${JSON.stringify(JSON.stringify([binding, missing]))};</script>${await r.text()}` });
  });
  await request.put('/api/settings/uiLevel', { data: '1' });
  try {
    await page.goto('/settings.php#settings-ui');
    await page.locator('#keyBindingsOpenBtn').click();
    const picker = page.locator('.keyBindingsCommand').first();
    const gone = page.locator('.keyBindingsCommand').nth(1).locator('option:checked');
    await expect(picker).toHaveValue('Set Variable');
    await page.locator('#keyBindingsSaveBtn').click();
    await expect(page.locator('#keyBindingsSaveStatus')).toHaveText('Saved.');
    expect(saved).toEqual([binding, missing]);
    await expect(picker.locator('option:checked')).toHaveText('Set Variable');
    await expect(gone).toHaveText(MISSING);

    // And they can be edited once it is there.
    fppd.away = false;
    await expect(page.locator('.keyBindingsArg').first()).toHaveValue('fppTests');
    await expect(gone).toHaveText(`${MISSING} (unavailable)`);
    await expect(picker.locator('option:checked')).toHaveText('Set Variable');
    saved = null;
    await page.locator('#keyBindingsSaveBtn').click();
    await expect.poll(() => (saved as any)?.[0]?.args?.slice(0, 3)).toEqual(binding.args);
    expect((saved as any)[1]).toEqual(missing);
  } finally {
    await request.put('/api/settings/uiLevel', { data: '0' });
  }
});
