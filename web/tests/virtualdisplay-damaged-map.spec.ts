import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { keepingFile } from './privacy-helpers';
import { putFile } from './settings-file';
import { MAP, OTHER_OUTPUTS, fakeStreams, loc, sendFrames, streamOpen } from './virtual-display';

// The 2D Virtual Display on a player whose pixel map is missing or no use, or
// has a damaged line: the page is whole and says what is wrong with the map.

test.skip(!container, 'writes the virtual display map in the run-web.sh container');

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
  ['a map of a preview without a size', '0,0\n100,200,10,0,3,RGB\n', BAD_MAP],
  ['a map that is something else', 'not,a map\n1,2,3,0,3,RGB\n', BAD_MAP],
  ['a map whose pixels are damaged', '640,480\n??,??,??,0,3,RGB\n', BAD_MAP],
];

const keeping = (fn: () => Promise<void>) => keepingFile(MAP, () => keepingFile(OTHER_OUTPUTS, async () => {
  putFile(OTHER_OUTPUTS, '{"channelOutputs": []}');
  await fn();
}));

test.beforeEach(async ({ page }) => { await fakeStreams(page); });

for (const [name, map, says] of CASES) {
  test(`with ${name} the 2D view comes up and says so`, async ({ page }) => {
    // Regression: 52eb3054b.  PHP stopped at the map's size or at the pixel, so
    // the page ended there, with no view; and nothing said why one is empty.
    await keeping(async () => {
      if (map === null) inPlayer('rm', '-f', MAP);
      else putFile(MAP, map);
      await page.goto('/virtualdisplaywrapper.php');
      const note = page.locator('#virtualDisplayMapProblem');
      await expect(note).toBeVisible();
      await expect(note).toContainText(says);
      await expect(note).toContainText(HOW);
      await expect(page.locator('#vCanvas')).toBeVisible();
      await expect(page.locator('#footer')).toBeVisible();

      // fppd may still send pixels of the map it started with; the fixture
      // fails on a page error.
      await streamOpen(page);
      await sendFrames(page, `/00:${loc(100, 280)}`);
      await expect.poll(() => page.evaluate(() => (window as any).pendingUpdates.length)).toBe(0);
    });
  });
}

test('damaged and blank lines in a map cost only themselves', async ({ page }) => {
  // Regression: 52eb3054b.  One such line ended the page, however many good
  // ones were around it.
  await keeping(async () => {
    putFile(MAP, '\n# fpp-tests\n\n# more\n1024,576\n100,476,0,0,3,RGB,8\n??,??,??,3,3,RGB,8\n\n300,376,0,6,3,RGB,8\n');
    await page.goto('/virtualdisplaywrapper.php');
    await expect(page.locator('#vCanvas')).toBeVisible();
    await expect(page.locator('#virtualDisplayMapProblem')).toHaveCount(0);
    await streamOpen(page);
    // fppd reads the damaged line as a pixel at 0,0 and sends that one too.
    await sendFrames(page, `/00:${loc(100, 100)};${loc(0, 576)};${loc(300, 200)}`);
    const red = (x: number, y: number) => page.locator('#vCanvas').evaluate((c: HTMLCanvasElement, p) => {
      const [r, g, b] = c.getContext('2d')!.getImageData(p[0], p[1], 1, 1).data;
      return r > 200 && g < 60 && b < 60;
    }, [x, y]);
    await expect.poll(() => red(100, 100)).toBe(true);
    expect(await red(300, 200)).toBe(true);
  });
});
