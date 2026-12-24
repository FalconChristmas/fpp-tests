import { test, expect } from './fixtures';
import { container } from './container';
import { settingInFile } from './settings-file';
import { LOCAL, fppSystem, openMultiSyncPage } from './multisync-page';

// Which remotes are sent MultiSync packets one by one: the boxes by their
// addresses, kept as the MultiSyncRemotes setting fppd reads its unicast
// destinations from (a plain comma-separated list).

test.skip(!container, 'changes the player\'s MultiSync settings');

const A = '192.0.2.31';
const B = '192.0.2.32';
const START: Record<string, string> = {
  MultiSyncEnabled: '1', MultiSyncUnicast: '0', MultiSyncBroadcast: '0', MultiSyncMulticast: '0', MultiSyncRemotes: '' };
const set = async (request: any, values: Record<string, string>) => {
  for (const [k, v] of Object.entries(values)) await request.put(`/api/settings/${k}`, { data: v, headers: { 'Content-Type': 'text/plain' } });
};
test.beforeEach(({ request }) => set(request, START));
test.afterEach(({ request }) => set(request, { ...START, MultiSyncEnabled: '0', MultiSyncUnicast: '1' }));

const stub = { systems: [fppSystem(LOCAL, 'fpptests-local'), fppSystem(A, 'fpptests-a'), fppSystem(B, 'fpptests-b')] };

test('the remotes ticked for unicast are stored as a list, and with none left multicast is turned on', async ({ page }) => {
  await openMultiSyncPage(page, stub);
  const box = (ip: string) => page.locator(`input.syncCheckbox[name="${ip}"]`);
  const growl = (text: string) => expect(page.locator('.jGrowl-message', { hasText: text })).toBeVisible();
  await box(B).check();
  await growl(`Remote List set to: '${B}'.`);
  await box(A).check();
  await growl(`Remote List set to: '${A},${B}'.`);
  expect(settingInFile('MultiSyncRemotes')).toBe(`${A},${B}`);
  await page.reload();
  await expect(box(A)).toBeChecked();
  await expect(box(B)).toBeChecked();

  await box(A).uncheck();
  await expect.poll(() => settingInFile('MultiSyncRemotes')).toBe(B);
  expect(settingInFile('MultiSyncMulticast')).toBe('0');
  await box(B).uncheck();
  await growl('Remote List Cleared.');
  await growl('No sync method was selected, so FPP will use Multicast.');
  await expect.poll(() => settingInFile('MultiSyncMulticast')).toBe('1');
  expect(settingInFile('MultiSyncRemotes') ?? '').toBe('');
});

test('a unicast list the player would not store says so', async ({ page }) => {
  await openMultiSyncPage(page, stub);
  await page.route('**/api/settings/MultiSyncRemotes', (r) => r.fulfill({ status: 500, body: '' }));
  await page.locator(`input.syncCheckbox[name="${A}"]`).check();
  const dialog = page.locator('.modal.show', { hasText: 'Save Remotes' });
  await expect(dialog).toContainText('Save Failed');
  await expect(page.locator('.jGrowl-message', { hasText: 'Remote List set to' })).toHaveCount(0);
  expect(settingInFile('MultiSyncRemotes') ?? '').toBe('');
});
