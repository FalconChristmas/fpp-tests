import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container } from './container';
import { keepingFile } from './privacy-helpers';
import { putFile } from './settings-file';
import { MAP, OTHER_OUTPUTS, fakeStreams, loc, sendFrames, setTabHidden, streamOpen, streamStates } from './virtual-display';

// What the 2D Virtual Display draws from fppd's stream: each pixel of the map
// xLights sent, in its place and colour.  fppd sends only the pixels that
// changed, named by their place, so the page has to work out the same names
// and keep every other pixel as it was.

test.skip(!container, 'writes the virtual display map in the run-web.sh container');

const HIGH = { red: '/00', green: '0/0', blue: '00/' };

// Open the page on a map: its size and [x, y, size?] pixels from the bottom
// left, as xLights writes them.
async function open(page: Page, map: string, pixelSize = 1) {
  putFile(MAP, map);
  // Off, so fppd has no display of its own to run; the page takes its size.
  putFile(OTHER_OUTPUTS, JSON.stringify({ channelOutputs: [{ type: 'HTTPVirtualDisplay', enabled: 0, startChannel: 1, channelCount: 3, pixelSize }] }));
  await fakeStreams(page);
  await page.goto('/virtualdisplaywrapper.php');
  await streamOpen(page);
}
const keeping = (fn: () => Promise<void>) => keepingFile(MAP, () => keepingFile(OTHER_OUTPUTS, fn));

// The colour drawn at a point of the canvas.
const at = (page: Page, x: number, y: number) => page.locator('#vCanvas').evaluate((c: HTMLCanvasElement, p) => {
  const [r, g, b] = c.getContext('2d')!.getImageData(p[0], p[1], 1, 1).data;
  return r > 200 && g < 60 && b < 60 ? 'red' : g > 200 && r < 60 && b < 60 ? 'green' : b > 200 && r < 60 && g < 60 ? 'blue'
    : r + g + b < 30 ? 'black' : `${r},${g},${b}`;
}, [x, y]);

test('pixels are drawn where the map has them, in the colour and size sent, and stay until they change', async ({ page }) => {
  await keeping(async () => {
    // As wide as the canvas, so a preview pixel is a canvas one.  The last
    // pixel has a size of its own.
    await open(page, '# fpp-tests\n1024,576\n100,476,0,0,RGB\n300,376,0,3,RGB\n500,276,0,6,RGB,1,5\n', 4);
    await sendFrames(page, `${HIGH.red}:${loc(100, 100)};${loc(300, 200)}|${HIGH.green}:${loc(500, 300)}`);
    await expect.poll(() => at(page, 100, 100)).toBe('red');
    expect(await at(page, 300, 200)).toBe('red');
    expect(await at(page, 500, 300)).toBe('green');
    // The output's pixel size (4) times the pixel's own (5): a circle 20 across.
    expect(await at(page, 507, 300)).toBe('green');
    expect(await at(page, 513, 300)).toBe('black');
    expect(await at(page, 100, 110)).toBe('black');

    // One pixel changes, then another, before the page has drawn either.
    await sendFrames(page, `${HIGH.blue}:${loc(100, 100)}`, `000:${loc(500, 300)}`);
    await expect.poll(() => at(page, 500, 300)).toBe('black');
    expect(await at(page, 100, 100), 'the first of two changes was lost').toBe('blue');
    expect(await at(page, 300, 200), 'a pixel that did not change was lost').toBe('red');
  });
});

test('a preview larger than 4096 is drawn too, fitted to the canvas', async ({ page }) => {
  await keeping(async () => {
    // Wider than 16:9, so the canvas is as wide as it can be and less high.
    await open(page, '8192,2048\n8000,1648,0,0,RGB\n80,1648,0,3,RGB\n', 8);
    expect(await page.locator('#vCanvas').evaluate((c: HTMLCanvasElement) => `${c.width}x${c.height}`)).toBe('1024x256');
    await sendFrames(page, `${HIGH.red}:${loc(8000, 400)}|${HIGH.blue}:${loc(80, 400)}`);
    await expect.poll(() => at(page, 1000, 50)).toBe('red');
    expect(await at(page, 10, 50)).toBe('blue');
  });
});

test('a page that falls behind starts over once, then keeps to the newest frame', async ({ page }) => {
  await keeping(async () => {
    await open(page, '1024,576\n100,476,0,0,RGB\n500,276,0,3,RGB\n', 8);
    // More than half a second of frames at once, as after a stall.
    const behind = (last: string) => [...Array(20).fill(`${HIGH.red}:${loc(100, 100)}`), `${last}:${loc(100, 100)}`];
    await sendFrames(page, ...behind(HIGH.red));
    await expect.poll(() => streamStates(page), 'fppd was not asked for every pixel again').toEqual([2, 1]);
    // Behind again at once: asking again would only add to it. The first of
    // these frames, alone in lighting a second pixel, is one it skips.
    await sendFrames(page, `${HIGH.red}:${loc(500, 300)}`, ...behind(HIGH.blue));
    await expect.poll(() => at(page, 100, 100)).toBe('blue');
    expect(await at(page, 500, 300), 'every frame it was behind by was still drawn').not.toBe('red');
    expect(await streamStates(page)).toEqual([2, 1]);
  });
});

test('Stop ends the stream for good, and a tab in the background takes none', async ({ page }) => {
  await keeping(async () => {
    await open(page, '1024,576\n100,476,0,0,RGB\n', 8);
    await setTabHidden(page, true);
    expect(await streamStates(page)).toEqual([2]);
    await setTabHidden(page, false);
    await expect.poll(() => streamStates(page)).toEqual([2, 1]);

    await page.getByRole('button', { name: 'Stop Virtual Display' }).click();
    await expect(page.locator('#stopButton')).toBeHidden();
    expect(await streamStates(page)).toEqual([2, 2]);
    await setTabHidden(page, true);
    await setTabHidden(page, false);
    expect(await streamStates(page), 'coming back to the tab undid Stop').toEqual([2, 2]);
  });
});
