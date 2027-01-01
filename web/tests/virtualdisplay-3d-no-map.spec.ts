import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { keepingFile } from './privacy-helpers';
import { putFile } from './settings-file';
import { MAP, OTHER_OUTPUTS, fakeStreams, sendFrames, streamOpen } from './virtual-display';

// The 3D Virtual Display on a player that has no pixel map, or one that is no
// use: the view still comes up, with the objects of xLights' 3D view, and the
// page says where the map comes from.

test.skip(!container, 'writes the virtual display map in the run-web.sh container');

// Three.js and WebGL in software are slow to start.
test.describe.configure({ timeout: 120_000 });

const VIEW = '/home/fpp/media/config/virtdisplay.json';
const HOW = "Your pixel map is uploaded from xLights via FPP Connect by ticking the 'Models' checkbox";
const NO_MAP = 'There is no pixel map on this device';
const BAD_MAP = 'The pixel map on this device is empty or damaged';
const NO_PIXELS = "The pixel map on this device has no pixels. xLights only puts models in it whose 'Preview' is 'Default'.";

const CASES: [string, string | null, string][] = [
  ['no map', null, NO_MAP],
  ['an empty map', '', BAD_MAP],
  ['a map of comments', '# fpp-tests\n', BAD_MAP],
  // What xLights uploads when no model is in its Default preview.
  ['a map with no pixels', '# fpp-tests\n640,480\n', NO_PIXELS],
  ['a map that is something else', 'not,a map\n1,2,3,0,RGB\n', BAD_MAP],
  ['a map whose pixels are damaged', '640,480\n??,??,??\n', BAD_MAP],
  ['a map', '# fpp-tests\n640,480\n100,200,10,0,RGB\n', ''],
  // fppd reads past these too.
  ['a map with blank lines and comments', '\n# fpp-tests\n\n# more\n640,480\n\n100,200,10,0,RGB\n', ''],
];

test.beforeEach(async ({ page }) => { await fakeStreams(page); });

for (const [name, map, says] of CASES) {
  for (const standalone of [false, true]) {
    test(`with ${name} the 3D view comes up${says ? ' and says so' : ''}${standalone ? ', standalone' : ''}`, async ({ page }) => {
      // Regression: c453603d5.  The page's script got no size for the
      // preview, so it did not run: no view, no objects, and nothing said why.
      await keepingFile(MAP, () => keepingFile(VIEW, () => keepingFile(OTHER_OUTPUTS, async () => {
        if (map === null) inPlayer('rm', '-f', MAP);
        else putFile(MAP, map);
        putFile(OTHER_OUTPUTS, '{"channelOutputs": []}');
        putFile(VIEW, JSON.stringify({ view_objects: [
          { name: 'fpp-tests-grid', Active: '1', DisplayAs: 'Gridlines', WorldPosX: '0', WorldPosY: '0', WorldPosZ: '0' },
        ] }));
        await page.goto(`/virtualdisplaywrapper3d.php${standalone ? '?standalone=true' : ''}`);
        await expect.poll(() => page.evaluate(() => (window as any).sceneInitialized === true), { timeout: 30_000 }).toBe(true);
        await expect(page.locator('#canvas-container canvas')).toBeVisible();
        await expect.poll(() => page.evaluate(() => (window as any).loadedObjects.length)).toBe(1);
        expect(await page.evaluate(() => (window as any).pixelData.length)).toBe(says ? 0 : 1);

        const note = page.locator('#virtualDisplayMapProblem');
        if (says) {
          await expect(note).toBeVisible();
          await expect(note).toContainText(says);
          await expect(note).toContainText(HOW);
        } else {
          await expect(note).toHaveCount(0);
        }

        // fppd may send frames all the same, and the test color can be used;
        // the fixture fails on a page error from either.
        await streamOpen(page);
        await sendFrames(page, '00/:0');
        await expect.poll(() => page.evaluate(() => (window as any).pendingUpdates.length)).toBe(0);
        if (!standalone) {
          await page.locator('#pixelOffsetToggle').click();
          await page.locator('#testModeToggle').check();
          await expect(page.locator('#testModeStatus')).toHaveText('Static color active');
          await page.locator('#testModeToggle').uncheck();
        }
      })));
    });
  }
}

test('without pixels the camera starts as far away as for pixels all over the preview', async ({ page }) => {
  // Regression: c453603d5.  The distance came from pixels that were not
  // there, so the camera started nowhere near the objects.
  const distance = async (map: string) => {
    putFile(MAP, map);
    await page.goto('/virtualdisplaywrapper3d.php');
    await expect.poll(() => page.evaluate(() => (window as any).sceneInitialized === true), { timeout: 30_000 }).toBe(true);
    return page.evaluate(() => (window as any).camera.position.length());
  };
  await keepingFile(MAP, async () => {
    const withPixels = await distance('640,480\n0,0,0,0,3,RGB\n640,480,0,3,3,RGB\n');
    expect(await distance('640,480\n')).toBeCloseTo(withPixels, 3);
  });
});
