import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { LOCAL, fppSystem, openMultiSyncPage } from './multisync-page';

// The MultiSync page over one of each kind of device: the Platform filter
// takes each kind by its type id, and Refresh Stats asks each one the way it
// answers (its own type of /api/system/status, or none it knows).

const KINDS: [name: string, typeId: number, filter: string, polledAs?: string][] = [
  ['pi', 13, 'FPP (Raspberry Pi)', 'FPP'],
  ['beagle', 0x42, 'FPP (BeagleBone)', 'FPP'],
  ['armbian', 0x60, 'FPP (Armbian)', 'FPP'],
  ['mac', 0x70, 'FPP (MacOS)', 'FPP'],
  ['falconv3', 0x81, 'Falcon', 'FV3'],
  ['falconv4', 0x88, 'FalconV4', 'FV4'],
  ['genius', 0xa0, 'Genius', 'Genius'],
  ['baldrick', 0xc4, 'Non-FPP (All)', 'Baldrick'],
  ['sandevices', 0xff, 'SanDevices'],
  ['twinkly', 0xfa, 'Twinkly'],
  ['wled', 0xfb, 'WLED', 'WLED'],
  ['unknown', 0, 'Unknown'],
];
const ip = (i: number) => `192.0.2.${100 + i}`;
const systems = [fppSystem(LOCAL, 'fpptests-local', { typeId: 0x71 }), ...KINDS.map(([name, typeId], i) => fppSystem(ip(i), `fpptests-${name}`,
  typeId > 0 && typeId < 128 ? { typeId } : { typeId, type: name, model: name, version: '1.0', uuid: '', fppModeString: 'bridge' }))];
const hostnames = async (page: Page) => (await page.locator('#fppSystems tr.systemRow span[id^="fpp_"][id$="_hostname"]').allTextContents())
  .map((t) => t.replace('fpptests-', '')).sort();

test('the Platform filter picks out each kind of device', async ({ page }) => {
  test.setTimeout(90_000); // thirteen filters, half a second each before the table acts
  await openMultiSyncPage(page, { systems });
  const filter = page.locator('select.bootstrap-table-filter-control-platform');
  const nonFPP = KINDS.filter(([, id]) => id === 0 || id > 127).map(([n]) => n).sort();
  const show = (value: string, want: string[]) => expect(async () => {
    // Drawing the filtered rows makes the select anew: one changed just before
    // that, faster than a person would, is lost.
    await filter.selectOption(value);
    await expect.poll(() => hostnames(page), { timeout: 2_000 }).toEqual(want);
  }).toPass({ timeout: 12_000 });
  for (const [name, , label] of KINDS) {
    const option = filter.locator('option').filter({ hasText: new RegExp(`^${label.replace(/[()]/g, '\\$&')}$`, 'i') });
    await show((await option.getAttribute('value'))!, label.startsWith('Non-FPP') ? nonFPP : [name]);
  }
  await show('', ['local', ...KINDS.map(([n]) => n)].sort());
});

test('Refresh Stats asks each device again, the way its kind answers', async ({ page }) => {
  let asked: string[] = [];
  await openMultiSyncPage(page, { systems, status: (ips, type) => { asked.push(...ips.map((a) => `${type} ${a}`)); return {}; } });
  const want = KINDS.flatMap(([, , , type], i) => type ? [`${type} ${ip(i)}`] : []).sort();
  const remotes = () => [...new Set(asked)].filter((a) => !a.endsWith(` ${LOCAL}`)).sort();
  await expect.poll(remotes).toEqual(want);
  asked = [];
  await page.locator('#refreshStatsButton').click();
  await expect.poll(remotes).toEqual(want);
});
