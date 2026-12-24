import { test, expect } from './fixtures';
import { answerUpdateCheck } from './standin-http';
import { LOCAL, fppSystem, openMultiSyncPage, systemRow } from './multisync-page';

// fppd keeps what each remote last said about itself and sends it with the
// systems list.  The MultiSync page draws it at once, so a remote that is slow
// to answer a status poll, or is off, still shows what it is.

const REMOTE = '192.0.2.51';

test("a remote that answers no poll shows what fppd knows of it", async ({ page }) => {
  await answerUpdateCheck(page);
  await openMultiSyncPage(page, {
    systems: [
      fppSystem(LOCAL, 'fpptests-local', { version: '10.x-master-1-gaaa1111bb-dirty' }),
      fppSystem(REMOTE, 'fpptests-remote', {
        version: '10.x-master-9-gccc3333dd-dirty',
        systemInfo: {
          Platform: 'Raspberry Pi', SubPlatform: 'Pi 5', OSVersion: 'v2026-10', HostDescription: 'Garage <roof>',
          LocalGitVersion: 'ccc3333', Branch: 'v10.x', UpgradeSource: '192.0.2.99', backgroundColor: '008000',
          channelInputsEnabled: false, channelOutputsEnabled: true,
        },
        capeInfo: { present: true, name: 'fpptests-cape', version: '1.2', designer: 'Ann', description: 'Sixteen strings' },
      }),
    ],
  });
  const row = systemRow(page, REMOTE);
  await expect(row).toContainText('Pi 5');
  await expect(row).toContainText('v2026-10');
  await expect(row.locator('.hostDescriptionSM')).toHaveText('Garage <roof>');
  await expect(row).toContainText(/COMMIT:\s*ccc3333/);
  await expect(row).toContainText(/BRANCH:\s*v10\.x/);
  // Where it updates from, when that is not GitHub.
  await expect(row).toContainText(/ORIGIN:\s*192\.0\.2\.99/);
  await expect(row.locator('.channel-io-icon-output')).toHaveCount(1);
  await expect(row.locator('.channel-io-icon-input')).toHaveCount(0);
  await expect(row.locator('small', { hasText: 'fpptests-cape' })).toHaveAttribute('title', 'Version: 1.2\nDesigner: Ann\nSixteen strings');
  // Its own colour, as sorting by colour and the row show it.
  await expect(row).toHaveCSS('background-color', 'rgb(0, 128, 0)');

  // Changed files: each one's own Developer settings.
  const modified = (ip: string) => systemRow(page, ip).getByRole('link', { name: 'Modified' });
  await expect(row).not.toContainText('dirty', { useInnerText: true });
  await expect(modified(REMOTE)).toHaveAttribute('href', `http://${REMOTE}/settings.php#settings-developer`);
  await expect(modified(LOCAL)).toHaveAttribute('href', 'settings.php#settings-developer');
});
