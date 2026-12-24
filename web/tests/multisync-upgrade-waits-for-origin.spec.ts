import { test, expect } from './fixtures';
import { LOCAL, fppStatus, fppSystem, openMultiSyncPage, statusesIn, systemRow, tickSystems } from './multisync-page';

// A remote can take its FPP updates from another FPP instead of GitHub.  When
// both are upgraded in one go from the MultiSync page, it has to wait for the
// other one, or it fetches the version that one is about to leave.

const ORIGIN = '192.0.2.21';
const FOLLOWER = '192.0.2.22';
const stub = {
  systems: [fppSystem(LOCAL, 'fpptests-local'), fppSystem(ORIGIN, 'fpptests-origin'), fppSystem(FOLLOWER, 'fpptests-follower')],
  status: () => ({ [ORIGIN]: fppStatus(), [FOLLOWER]: fppStatus({}, { UpgradeSource: ORIGIN }) }),
};

test('a remote that updates from another one waits for it, and its Retry does not', async ({ page }) => {
  let fail = true;
  const alerts: string[] = [];
  page.on('dialog', (d) => { alerts.push(d.message()); return d.accept(); });
  const runs = await openMultiSyncPage(page, { ...stub, jobOk: (j) => j.ip !== FOLLOWER || !fail });
  await statusesIn(page, [ORIGIN, FOLLOWER]);
  await page.selectOption('#multiAction', 'upgradeFPP');
  await tickSystems(page, [ORIGIN, FOLLOWER]);
  await page.locator('#performActionButton').click();
  await expect.poll(() => runs.length).toBe(1);
  const job = (ip: string) => runs[0].jobs.find((j) => j.ip === ip);
  expect(runs[0].jobs.map((j) => j.type)).toEqual(['upgrade', 'upgrade']);
  expect(job(ORIGIN).after).toBeUndefined();
  expect(job(FOLLOWER).after).toBe(job(ORIGIN).id);

  // Its log says what it waits for.
  const id = await systemRow(page, FOLLOWER).getAttribute('id');
  const log = page.locator(`[id="${id}_logText"]`);
  await expect(log).toHaveValue(new RegExp(`Waiting for origin \\(${ORIGIN.replace(/\./g, '\\.')}\\) to finish updating`));
  await expect.poll(() => alerts).toEqual([`Update failed for FPP systems at: ${FOLLOWER}`]);

  // Retried alone, there is nothing left to wait for.
  fail = false;
  await page.locator(`[id="${id}_failButtons"]`).getByText('Retry').click();
  await expect.poll(() => runs.length).toBe(2);
  expect(runs[1].jobs.map((j) => [j.ip, j.type, j.after])).toEqual([[FOLLOWER, 'upgrade', undefined]]);
  await expect(page.locator(`[id="${id}_doneButtons"]`)).toBeVisible();
  await expect(page.locator(`[id="${id}_failButtons"]`)).toBeHidden();
});

test('a remote upgraded without the one it updates from starts at once', async ({ page }) => {
  const runs = await openMultiSyncPage(page, stub);
  await statusesIn(page, [ORIGIN, FOLLOWER]);
  await page.selectOption('#multiAction', 'upgradeFPP');
  await tickSystems(page, [FOLLOWER]);
  await page.locator('#performActionButton').click();
  await expect.poll(() => runs.length).toBe(1);
  expect(runs[0].jobs.map((j) => [j.ip, j.after])).toEqual([[FOLLOWER, undefined]]);
});
