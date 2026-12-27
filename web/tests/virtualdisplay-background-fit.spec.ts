import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { keepingFile } from './privacy-helpers';
import { putFile } from './settings-file';
import { MAP, OTHER_OUTPUTS, fakeStreams, loc, sendFrames, streamOpen } from './virtual-display';

// The 2D Virtual Display's background picture when it is not the shape of the
// preview, and pixels one dot big over it (www/virtualdisplaybody.php).  Bigger
// pixels are virtualdisplay-frames.spec.ts's.

test.skip(!container, 'writes the background and the map in the run-web.sh container');

const BACKGROUND = '/home/fpp/media/images/virtualdisplaybackground.jpg';

test('a tall picture is as high as the preview and keeps its shape, and one-dot pixels are lit', async ({ page }) => {
  await page.goto('about:blank');
  const jpeg = await page.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = c.height = 90;
    const x = c.getContext('2d')!;
    x.fillStyle = '#ff0000'; x.fillRect(0, 0, 90, 90);
    return c.toDataURL('image/jpeg', 0.95).split(',')[1];
  });
  await keepingFile(MAP, () => keepingFile(OTHER_OUTPUTS, () => keepingFile(BACKGROUND, async () => {
    putFile(MAP, '1024,576\n900,476,0,0,RGB\n');
    putFile(OTHER_OUTPUTS, JSON.stringify({ channelOutputs: [{ type: 'HTTPVirtualDisplay', enabled: 0, startChannel: 1, channelCount: 3, pixelSize: 1 }] }));
    inPlayer('sh', '-c', 'mkdir -p "$(dirname "$2")"; printf "%s" "$1" | base64 -d > "$2"', 'sh', jpeg, BACKGROUND);
    await fakeStreams(page);
    await page.goto('/virtualdisplaywrapper.php');
    await streamOpen(page);
    const at = (x: number, y: number) => page.locator('#vCanvas').evaluate((c: HTMLCanvasElement, p) => {
      const [r, g, b] = c.getContext('2d')!.getImageData(p[0], p[1], 1, 1).data;
      return g > 200 ? 'green' : r > 200 && b < 60 ? 'red' : r + g + b < 30 ? 'black' : `${r},${g},${b}`;
    }, [x, y]);
    // Square, on a canvas 1024 by 576: 576 across, down to the bottom.
    await expect.poll(() => at(560, 560)).toBe('red');
    expect(await at(592, 560)).toBe('black');
    await sendFrames(page, `0/0:${loc(900, 100)}`);
    await expect.poll(() => at(900, 100)).toBe('green');
    expect(await at(902, 100)).toBe('black');
  })));
});
