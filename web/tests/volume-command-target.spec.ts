import { test, expect } from './fixtures';
import type { APIRequestContext, Page } from '@playwright/test';
import { container } from './container';
import { whenModalShown } from './dialogs';
import { setSettingInFile, snapshotSettings } from './settings-file';

// The optional Target of Volume Set and Volume Adjust, in the command editor.
// Feature: d2688da77.
// It picks one node of the PipeWire graph, which only the Advanced (Full
// PipeWire) media backend lets a user set up beyond the stream slots, so in
// Simple mode the editor leaves it out: the command is just the volume.  It still shows for a saved
// command that has a target, and for one sent to other players, which may be
// Advanced themselves.

test.skip(!container, "sets the run-web.sh container's media backend");

const INSTANT = 'api/configfile/instantCommand.json';
const COMMANDS = ['Volume Set', 'Volume Adjust'];

let restoreSettings: () => void;
let instant: string | null = null;
test.beforeEach(async ({ request }) => {
  restoreSettings = snapshotSettings();
  const r = await request.get(INSTANT);
  instant = r.ok() ? await r.text() : null;
});
test.afterEach(async ({ request }) => {
  restoreSettings();
  await request.post(INSTANT, { data: Buffer.from(instant ?? '{}') });
});

async function openWith(page: Page, request: APIRequestContext, command: unknown) {
  const r = await request.post(INSTANT, { data: Buffer.from(JSON.stringify(command)) });
  expect(r.ok(), await r.text()).toBe(true);
  await page.goto('/index.php');
  const presets = page.waitForResponse((res) => res.url().includes('commandPresets.json'));
  await page.locator('button', { hasText: 'Run FPP Command' }).click();
  await presets;
  // The volume is the control: the command's arguments have been drawn.
  await expect(page.locator('#tblCommandEditor_arg_1')).toBeVisible({ timeout: 15_000 });
  return {
    row: page.locator('#tblCommandEditor_arg_2_row'),
    target: page.locator('#tblCommandEditor_arg_2'),
    multisync: page.locator('#tblCommandEditor_multisync'),
  };
}

// The arguments the dialog would save or run.
const toSave = (page: Page) =>
  page.evaluate(() => (window as any).CommandToJSON('editorCommand', 'tblCommandEditor', {}).args);

for (const command of COMMANDS) {
  for (const backend of ['pipewire-simple', undefined]) {
    test(`${command} has no Target with the media backend ${backend ?? 'not set'}`, async ({ page, request }) => {
      setSettingInFile('MediaBackend', backend);
      const { row, target } = await openWith(page, request, { command, args: ['40'] });
      await expect(row).toBeHidden();
      // Hidden, it is still saved in its place, blank: the master volume.
      await expect(target).toHaveValue('');
      expect(await toSave(page)).toEqual(['40', '']);
    });
  }

  test(`${command} offers a named Master Volume and the slots in Advanced mode`, async ({ page, request }) => {
    setSettingInFile('MediaBackend', 'pipewire');
    const { row, target } = await openWith(page, request, { command, args: ['40'] });
    await expect(row).toBeVisible();
    await expect(target).toHaveValue('');
    expect((await target.locator('option').allTextContents()).slice(0, 6)).toEqual([
      '-- Master Volume --', 'Stream Slot 1', 'Stream Slot 2', 'Stream Slot 3', 'Stream Slot 4', 'Stream Slot 5',
    ]);
    await row.locator('.argHelpIcon').hover();
    await expect(page.locator('.tooltip').filter({ hasText: 'Leave as Master Volume to change everything.' })).toBeVisible();
  });
}

for (const saved of ['slot:2', 'sink:fpp_group_gone']) {
  test(`in Simple mode a saved target ${saved} is shown and kept`, async ({ page, request }) => {
    // The second is an output group of an Advanced setup, no longer listed.
    setSettingInFile('MediaBackend', 'pipewire-simple');
    const { row, target } = await openWith(page, request, { command: 'Volume Set', args: ['40', saved] });
    await expect(row).toBeVisible();
    await expect(target).toHaveValue(saved);
    expect(await toSave(page)).toEqual(['40', saved]);
  });
}

test('in Simple mode the Target comes and goes with Multisync', async ({ page, request }) => {
  setSettingInFile('MediaBackend', 'pipewire-simple');
  const { row, multisync } = await openWith(page, request, { command: 'Volume Set', args: ['40'] });
  await expect(row).toBeHidden();
  await multisync.check();
  await expect(row).toBeVisible();
  await multisync.uncheck();
  await expect(row).toBeHidden();
});

test('in Simple mode a command saved with Multisync shows its Target', async ({ page, request }) => {
  setSettingInFile('MediaBackend', 'pipewire-simple');
  const { row } = await openWith(page, request, { command: 'Volume Set', args: ['40', ''], multisyncCommand: true, multisyncHosts: '' });
  await expect(row).toBeVisible();
});

// The Playlist Editor draws a command's arguments inline, in a table of its own
// and after the entry's: opened, and saved with only the volume changed.
for (const saved of ['', 'slot:2', 'sink:fpp_group_gone']) {
  test(`in Simple mode a playlist entry with ${saved ? `the target ${saved} shows` : 'no target hides'} it, and keeps it on save`, async ({ page, request }) => {
    const name = 'fpp-tests-volume-target';
    setSettingInFile('MediaBackend', 'pipewire-simple');
    const entry = { type: 'command', enabled: 1, playOnce: 0, command: 'Volume Set', args: ['40', saved], multisyncCommand: false, multisyncHosts: '' };
    const r = await request.post(`/api/playlist/${name}`, {
      data: { name, version: 4, desc: '', repeat: 0, loopCount: 0, leadIn: [], mainPlaylist: [entry], leadOut: [], playlistInfo: {} },
    });
    expect(r.ok()).toBe(true);
    try {
      await page.goto('/playlists.php');
      await page.locator('.playlistCard h3', { hasText: new RegExp(`^${name}$`) }).click();
      await expect(page.locator('#playlistEditor')).toHaveClass(/hasPlaylistDetailsLoaded/);
      await whenModalShown(page, () => page.locator('.playlistRowEditButton').first().click());
      const modal = page.locator('.modal.show');
      const arg = (n: number) => page.locator(`#playlistEntryCommandOptions_arg_${n}`);
      await expect(arg(1)).toBeVisible();
      await expect(arg(1)).toHaveValue('40');
      await expect(arg(2)).toHaveValue(saved);
      await expect(page.locator('#playlistEntryCommandOptions_arg_2_row')).toBeVisible({ visible: saved !== '' });
      // A volume change shows that the save was this one.
      await arg(1).fill('41');
      await modal.getByRole('button', { name: 'Save', exact: true }).click();
      await expect(modal).toBeHidden();
      const posted = page.waitForResponse((res) => res.request().method() === 'POST' && new URL(res.url()).pathname === `/api/playlist/${name}`);
      await page.getByRole('button', { name: 'Save Playlist' }).click();
      expect((await posted).ok()).toBe(true);
      const main = (await (await request.get(`/api/playlist/${name}`)).json()).mainPlaylist;
      expect(main).toHaveLength(1);
      expect(main[0].args).toEqual(['41', saved]);
    } finally {
      await request.delete(`/api/playlist/${name}`);
    }
  });
}
