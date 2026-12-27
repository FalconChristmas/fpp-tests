import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { exists, putFile, readFile } from './settings-file';

// The Pixel Strings tab on a cape licensed for some of its outputs
// (co-pixelStrings.php getLicensedOutputs(): the signature's licensePorts):
// those have their full pixel count, and the ones past them are held to 50.
// The harness is pixel-strings-cape-warnings.spec.ts's, which has the capes
// with no licence at all.

test.skip(!container, 'changes the platform and config inside the run-web.sh container');

const MEDIA = '/home/fpp/media';
const PLATFORM = '/etc/fpp/platform', CAPE_FILE = `${MEDIA}/tmp/strings/FppTestsStrings.json`;
const CAPE_INFO = `${MEDIA}/tmp/cape-info.json`, CONFIG = `${MEDIA}/config/co-bbbStrings.json`, SETTINGS = `${MEDIA}/settings`;
const FILES = [PLATFORM, CAPE_FILE, CAPE_INFO, CONFIG, SETTINGS];
let kept: (string | null)[] = [];
test.beforeEach(() => {
  kept = FILES.map((f) => (exists(f) ? readFile(f) : null));
  inPlayer('mkdir', '-p', '/etc/fpp', `${MEDIA}/tmp/strings`);
  putFile(PLATFORM, 'BeagleBone Black\n');
  putFile(CAPE_FILE, JSON.stringify({ name: 'FppTestsStrings', longName: 'fpp-tests string cape', numSerial: 0,
    outputs: [{ pin: 'P8-08' }, { pin: 'P8-10' }, { pin: 'P8-12' }], groups: [{ start: 1, count: 3 }] }));
  const string = (n: number) => ({ description: 'fpp-tests', startChannel: n * 600, pixelCount: 100, groupCount: 0, reverse: 0,
    colorOrder: 'RGB', nullNodes: 0, endNulls: 0, zigZag: 0, brightness: 100, gamma: '1.0' });
  putFile(CONFIG, JSON.stringify({ channelOutputs: [{ type: 'BBB48String', subType: 'FppTestsStrings', pinoutVersion: '1.x', enabled: 1,
    startChannel: 1, channelCount: -1, outputCount: 3,
    outputs: [0, 1, 2].map((i) => ({ portNumber: i, protocol: 'ws2811', differentialType: 0, virtualStrings: [string(i)] })) }] }));
});
test.afterEach(() => FILES.forEach((f, i) => { const k = kept[i]; if (k === null) inPlayer('rm', '-f', f); else putFile(f, k); }));

for (const [licensed, limited] of [[2, [false, false, true]], [3, [false, false, false]]] as const) {
  test(`a cape licensed for ${licensed} of its 3 outputs limits ${licensed === 3 ? 'none' : 'only the third'}`, async ({ page }) => {
    putFile(CAPE_INFO, JSON.stringify({ id: 'FppTestsStrings', name: 'fpp-tests strings', version: '1.0', serialNumber: 'SN0001',
      provides: ['strings'], verifiedKeyId: 'fp', signed: { licensePorts: String(licensed) } }));
    page.on('dialog', (d) => d.accept());
    await page.goto('/channeloutputs.php');
    await page.locator('#stringTab-tab').click();
    await expect(page.locator('#PixelString_enable')).toBeChecked({ timeout: 15_000 });
    const box = page.locator('#capeWarningsDiv');
    if (licensed === 2) await expect(box).toContainText('This cape is licensed for 2 out of 3 outputs.');
    else await expect(box).toBeHidden();
    for (const [i, over] of limited.entries()) {
      const count = page.locator(`#PixelString tr[id$="_Output_0_${i}_0"] input.vsPixelCount`);
      await expect(count).toHaveValue('100');
      if (over) await expect(count, `output ${i + 1}`).toHaveClass(/inputError/);
      else await expect(count, `output ${i + 1}`).not.toHaveClass(/inputError/);
    }
  });
}
