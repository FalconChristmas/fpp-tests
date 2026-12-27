import { test, expect } from './fixtures';
import { LOCAL, fppStatus, fppSystem, openMultiSyncPage, refreshStats, systemRow } from './multisync-page';

// A warning under a MultiSync row goes away once the system no longer reports
// it.
//
// Regression: e2cd51d0e (fpp#3361).  The page wrote the warnings only when
// there were some, so the last ones stayed until the page was reloaded.

const REMOTE = '192.0.2.21';
const WARNING = 'fpp-tests old warning';

test("a remote's warning goes away once the remote no longer reports it", async ({ page }) => {
  let answer: Record<string, unknown> = { status_name: 'playing', current_sequence: 'before.fseq', warnings: [WARNING, 'fpp-tests other'] };
  await openMultiSyncPage(page, {
    systems: [fppSystem(LOCAL, 'fpptests-local'), fppSystem(REMOTE, 'fpptests-remote')],
    status: (ips, type) => (type === 'FPP' ? Object.fromEntries(ips.map((ip) => [ip, fppStatus(ip === REMOTE ? answer : {})])) : {}),
  });
  const row = systemRow(page, REMOTE);
  const warnings = page.locator('#fppSystems tr.warning-row:visible');
  await expect(warnings).toHaveText([`${WARNING}fpp-tests other`]);

  // The controls: one of the two goes, and a remote that can't be reached
  // keeps what it had, as its row does.
  answer = { ...answer, current_sequence: 'between.fseq', warnings: [WARNING] };
  await refreshStats(page, 'FPP');
  await expect(row).toContainText('between');
  await expect(warnings).toHaveText([WARNING]);
  answer = { status_name: 'unreachable', warnings: undefined, advancedView: undefined };
  await expect(async () => {
    await refreshStats(page, 'FPP');
    await expect(row).toContainText('Unreachable', { timeout: 500 });
  }).toPass({ timeout: 15_000 });
  await expect(warnings).toHaveText([WARNING]);

  answer = { status_name: 'playing', current_sequence: 'after.fseq', warnings: [] };
  await refreshStats(page, 'FPP');
  await expect(row).toContainText('after');
  await expect(warnings).toHaveCount(0);

  // And it can come back.
  answer = { ...answer, warnings: [WARNING] };
  await refreshStats(page, 'FPP');
  await expect(warnings).toHaveText([WARNING]);
});

for (const [then, what] of [['ends', 'its test mode ends'], ['off', 'it is switched off']] as const) {
  test(`a Falcon V4's test mode warning goes away once ${what}`, async ({ page }) => {
    const P = { BS: 60, T1: 300, T2: 300, V1: 124, V2: 50, TS: 1, U: 100, BR: 16 };
    let answer: unknown = { status_name: 'idle', P };
    await openMultiSyncPage(page, {
      systems: [fppSystem(LOCAL, 'fpptests-local'), fppSystem(REMOTE, 'fpptests-falcon', {
        typeId: 0x88, type: 'Falcon F16V4', model: 'Falcon F16V4', version: '2.0', uuid: '', fppMode: 1, fppModeString: 'bridge' })],
      status: (_ips, type) => (type === 'FV4' ? { [REMOTE]: answer } : {}),
    });
    const warning = page.locator('#fppSystems tr.warning-row:visible', { hasText: 'Controller Test mode is active' });
    await refreshStats(page, 'FV4');
    await expect(warning).toHaveCount(1);
    await expect(systemRow(page, REMOTE)).toContainText('12.4v');

    answer = then === 'off' ? { status_name: 'unreachable' } : { status_name: 'idle', P: { ...P, TS: 0, V1: 125 } };
    await refreshStats(page, 'FV4');
    await expect(systemRow(page, REMOTE)).toContainText(then === 'off' ? 'Unreachable' : '12.5v');
    await expect(warning).toHaveCount(0);
  });
}
