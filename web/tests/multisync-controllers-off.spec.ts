import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { LOCAL, fppSystem, openMultiSyncPage, refreshStats, systemRow } from './multisync-page';

// The MultiSync page over controllers that are switched off.  fppd lists one
// for up to two hours after it was last heard from, and the player's answer
// for it is only a status_name.

const A = '192.0.2.21';
const B = '192.0.2.22';

const device = (ip: string, name: string, typeId: number, type: string) => fppSystem(ip, name, {
  typeId, type, model: type, version: '2.0', majorVersion: 2, minorVersion: 0, uuid: '',
  fppMode: 1, fppModeString: 'bridge', multiSyncCapable: 0 });

// What this player's own API says of an address nothing answers at.
async function unreachable(request: APIRequestContext, type: string, ip: string) {
  const all = await (await request.get(`/api/system/status?type=${type}&ip[]=${ip}`)).json();
  expect(all[ip].status_name).toBe('unreachable');
  return all[ip];
}

// Regression: 969b8ff38 (fpp#3359).  The page read a Falcon V4's P block
// without looking whether there was one, so the loop ended at the first
// controller that was off, and those after it stayed at "Last Seen".
test.describe('Falcon V4', () => {
  const alive = { status_name: 'idle', P: { BS: 60, T1: 300, T2: 300, V1: 124, V2: 50, TS: 0, U: 100, BR: 16 } };
  const systems = [fppSystem(LOCAL, 'fpptests-local'), device(A, 'fpptests-first', 0x88, 'Falcon F16V4'),
    device(B, 'fpptests-second', 0x88, 'Falcon F16V4')];

  for (const first of ['on (the control)', 'switched off', 'answering something else'] as const) {
    test(`the second controller shows its status with the first one ${first}`, async ({ page, request }) => {
      const answer = first === 'switched off' ? await unreachable(request, 'FV4', A)
        : first === 'answering something else' ? { status_name: 'Running' } : alive;
      await openMultiSyncPage(page, { systems, status: (_ips, type) => (type === 'FV4' ? { [A]: answer, [B]: alive } : {}) });
      await refreshStats(page, 'FV4');
      await expect(systemRow(page, B)).toContainText('12.4v');
      if (first === 'switched off') await expect(systemRow(page, A)).toContainText(/unreachable/i);
    });
  }
});

// Regression: c83b64555 (fpp#3391).  A Baldrick that was off showed "Idle" and
// an uptime of 0h 0m, a Falcon V3 "Bridging" and "undefined" for its values, a
// WLED the icon for a full Wi-Fi signal, and a Genius what it had said last.
for (const [type, typeId, on, shown] of [
  ['Baldrick', 0xC4, { status_name: 'Running', uptime: 90061 }, ['Idle', '1d 1h']],
  ['FV3', 0x80, { u: '1 day', v1: '12.1', v2: '12.2' }, ['Bridging', '1 day', '12.1']],
  ['WLED', 0xFB, { status_name: 'Running', uptime: 90061, wifi: { rssi: -50, signal: 90 } }, ['Running', '1d 1h']],
  ['Genius', 0xA0, { status_name: 'idle', system: { uptime_seconds: 90061 } }, ['idle', '1d 1h']],
] as const) {
  const systems = [fppSystem(LOCAL, 'fpptests-local'), device(A, 'fpptests-device', typeId, type)];

  test(`a ${type} that is switched off says so, with no values, and is itself again once it is back on`, async ({ page, request }) => {
    const off = await unreachable(request, type, A);
    let answer: unknown = on;
    await openMultiSyncPage(page, { systems, status: (_ips, t) => (t === type ? { [A]: answer } : {}) });
    const row = systemRow(page, A);
    const wifi = row.locator('.wifi-icon');
    for (const now of [on, off, on]) {
      answer = now;
      await refreshStats(page, type);
      if (now === on) {
        for (const text of shown) await expect(row).toContainText(text);
        await expect(wifi).toHaveCount(type === 'WLED' ? 1 : 0);
      } else {
        await expect(row).toContainText(/unreachable/i);
        for (const text of [...shown, 'undefined', '0h 0m']) await expect(row).not.toContainText(text);
        await expect(wifi).toHaveCount(0);
      }
    }
  });

  test(`a ${type} that is on shows what it says (the control)`, async ({ page }) => {
    await openMultiSyncPage(page, { systems, status: (_ips, t) => (t === type ? { [A]: on } : {}) });
    await refreshStats(page, type);
    for (const text of shown) await expect(systemRow(page, A)).toContainText(text);
    await expect(systemRow(page, A).locator('.wifi-icon')).toHaveCount(type === 'WLED' ? 1 : 0);
  });
}

// Regression: 7d5b9077c (fpp#3453).  Such an answer has no values, only the
// status_name the player's API adds.  A Falcon V4 and a Genius were skipped
// and stayed at "Unreachable"; a Falcon V3 showed "Bridging" and "undefined".
for (const [type, typeId] of [['FV3', 0x80], ['FV4', 0x88], ['Genius', 0xA0]] as const) {
  test(`a ${type} that is back on but answers something else is no longer shown as Unreachable`, async ({ page, request }) => {
    let answer: unknown = await unreachable(request, type, A);
    await openMultiSyncPage(page, {
      systems: [fppSystem(LOCAL, 'fpptests-local'), device(A, 'fpptests-device', typeId, type)],
      status: (_ips, t) => (t === type ? { [A]: answer } : {}) });
    const row = systemRow(page, A);
    await refreshStats(page, type);
    await expect(row).toContainText('Unreachable');
    answer = { status_name: 'Running' };
    await refreshStats(page, type);
    await expect(row).toContainText('Running');
    for (const text of ['Unreachable', 'undefined', 'Bridging']) await expect(row).not.toContainText(text);
  });
}

// Regression: c83b64555 (fpp#3391).
test('a WLED whose answer has no wifi block does not hide the one after it', async ({ page }) => {
  await openMultiSyncPage(page, {
    systems: [fppSystem(LOCAL, 'fpptests-local'), device(A, 'fpptests-first', 0xFB, 'WLED'), device(B, 'fpptests-second', 0xFB, 'WLED')],
    status: (_ips, t) => (t === 'WLED' ? { [A]: { status_name: 'Running', uptime: 100 },
      [B]: { status_name: 'Running', uptime: 90061, wifi: { rssi: -50, signal: 90 } } } : {}),
  });
  await refreshStats(page, 'WLED');
  await expect(systemRow(page, B)).toContainText('1d 1h');
  await expect(systemRow(page, A).locator('.wifi-icon')).toHaveCount(0);
});
