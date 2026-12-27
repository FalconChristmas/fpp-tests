import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container } from './container';
import { keepingFile } from './privacy-helpers';
import { putFile } from './settings-file';
import { MAP, OTHER_OUTPUTS, fakeStreams, loc, sendFrames, streamOpen, streamStates } from './virtual-display';

// Looking around the 3D Virtual Display (virtualdisplaybody3d.php) with a
// mouse and with fingers, and its stream coming back after fppd restarts.
// What it draws is virtualdisplay-3d.spec.ts's.

test.skip(!container, 'writes the virtual display map in the run-web.sh container');
test.describe.configure({ timeout: 120_000 });

const VIEW = '/home/fpp/media/config/virtdisplay.json';
const keeping = (fn: () => Promise<void>) => keepingFile(MAP, () => keepingFile(VIEW, () => keepingFile(OTHER_OUTPUTS, fn)));
async function open(page: Page, map = '640,480\n100,200,10,0,RGB\n300,50,-10,3,RGB\n', outputs: object[] = []) {
  putFile(MAP, map);
  putFile(VIEW, '{}');
  putFile(OTHER_OUTPUTS, JSON.stringify({ channelOutputs: outputs }));
  await fakeStreams(page);
  await page.goto('/virtualdisplaywrapper3d.php');
  await expect.poll(() => page.evaluate(() => (window as any).sceneInitialized === true), { timeout: 30_000 }).toBe(true);
  await streamOpen(page);
}

// The camera's place, and how far it is from the origin of what it looks at.
const camera = (page: Page): Promise<number[]> => page.evaluate(() => (window as any).camera.position.toArray().map((v: number) => Math.round(v * 10) / 10));
const canvas = (page: Page) => page.locator('#canvas-container canvas').first();
const size = (v: number[]) => Math.hypot(...v);

test('the mouse turns, moves and zooms the view', async ({ page }) => {
  await keeping(async () => {
    await open(page);
    const box = (await canvas(page).boundingBox())!;
    const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
    const start = await camera(page);
    await page.mouse.move(x, y);
    // Without a button, moving does nothing.
    await page.mouse.move(x + 60, y);
    expect(await camera(page)).toEqual(start);

    await page.mouse.down();
    await page.mouse.move(x + 160, y, { steps: 4 });
    await page.mouse.up();
    const turned = await camera(page);
    expect(turned[0]).not.toBeCloseTo(start[0], 0);
    // Turning sideways keeps the height.
    expect(turned[1]).toBeCloseTo(start[1], 0);
    await page.mouse.move(x, y);
    expect(await camera(page), 'the button is up').toEqual(turned);

    await page.mouse.down({ button: 'middle' });
    await page.mouse.move(x, y + 100, { steps: 4 });
    await page.mouse.up({ button: 'middle' });
    const moved = await camera(page);
    expect(moved[1]).toBeGreaterThan(turned[1]);

    await page.mouse.wheel(0, 100);
    await expect.poll(async () => size(await camera(page))).toBeGreaterThan(size(moved));
    const out = await camera(page);
    await page.mouse.wheel(0, -100);
    await expect.poll(async () => size(await camera(page))).toBeLessThan(size(out));
  });
});

test('one finger turns the view, and two pinch it closer', async ({ page }) => {
  await keeping(async () => {
    await open(page);
    const touch = (type: string, points: [number, number][]) => canvas(page).evaluate((el, [t, ps]) => {
      const touches = (ps as [number, number][]).map(([clientX, clientY], identifier) => new Touch({ identifier, target: el, clientX, clientY }));
      el.dispatchEvent(new TouchEvent(t as string, { touches, targetTouches: touches, changedTouches: touches, bubbles: true, cancelable: true }));
    }, [type, points] as const);
    const start = await camera(page);
    await touch('touchmove', [[300, 200]]);
    expect(await camera(page), 'no finger down').toEqual(start);
    await touch('touchstart', [[200, 200]]);
    await touch('touchmove', [[300, 200]]);
    const turned = await camera(page);
    expect(turned[0]).not.toBeCloseTo(start[0], 0);
    await touch('touchend', []);

    await touch('touchstart', [[200, 200], [300, 200]]);
    await touch('touchmove', [[150, 200], [350, 200]]);
    const near = await camera(page);
    expect(size(near)).toBeLessThan(size(turned));
    // One finger lifted: the other turns from where it is, with no jump.
    await touch('touchend', [[350, 200]]);
    expect(await camera(page)).toEqual(near);
    await touch('touchmove', [[350, 200]]);
    expect(await camera(page)).toEqual(near);
    await touch('touchcancel', []);
    await touch('touchmove', [[100, 100]]);
    expect(await camera(page)).toEqual(near);
  });
});

test('a stream that breaks says so and is opened again by itself, once', async ({ page }) => {
  await keeping(async () => {
    await open(page);
    const status = page.locator('#sseStatusIndicator');
    await expect(status).toHaveText('SSE Connected');
    const before = (await streamStates(page)).length;
    await page.evaluate(() => { const s = (window as any).fppTestsStreams.at(-1); s.onerror({}); s.onerror({}); });
    await expect(status).toHaveText('SSE Error - Reconnecting...');
    await expect(status).toHaveText('SSE Connected', { timeout: 10_000 });
    expect((await streamStates(page)).length).toBe(before + 1);
    // The new one is listened to, and the old one is not.
    const red = () => page.evaluate(() => (window as any).pixelMesh.instanceColor.array[0] as number);
    await page.evaluate((f) => (window as any).fppTestsStreams.at(-2).onmessage({ data: f }), '/00:0');
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    expect(await red()).toBe(0);
    await sendFrames(page, '/00:0');
    await expect.poll(red).toBe(1);
  });
});

test("a preview over 4096 wide, short lines, and the output's pixel size are read from the map", async ({ page }) => {
  await keeping(async () => {
    await open(page, '8192,2048\n8000,1648,0,0,RGB\n12,34\n80,1648,0,3,RGB,1,5\n',
      [{ type: 'Other', enabled: 0 }, { type: 'HTTPVirtualDisplay3D', enabled: 0, pixelSize: 4 }]);
    const pixels = await page.evaluate(() => (0, eval)('pixelData').map((p: any) => [p.key, p.size]));
    // The names fppd's 2D stream has for the same places; the second has a size of its own.
    expect(pixels).toEqual([[loc(8000, 400), 4], [loc(80, 400), 20]]);
  });
});
