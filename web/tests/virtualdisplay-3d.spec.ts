import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container, inPlayer } from './container';
import { keepingFile } from './privacy-helpers';
import { putFile } from './settings-file';
import { MAP, OTHER_OUTPUTS, fakeStreams, sendFrames, setTabHidden, streamOpen, streamStates } from './virtual-display';

// The 3D Virtual Display (virtualdisplaywrapper3d.php): the pixels of the map
// xLights sent at their places in space, lit from fppd's stream, among the
// objects of xLights' 3D view (virtdisplay.json).  Unlike the 2D page's, a 3D
// frame names every lit pixel, by its number in the map.

test.skip(!container, 'writes the virtual display map in the run-web.sh container');

// Three.js and WebGL in software are slow to start.
test.describe.configure({ timeout: 120_000 });

const VIEW = '/home/fpp/media/config/virtdisplay.json';
const PIXELS = '# fpp-tests\n640,480\n100,200,10,0,RGB\n300,50,-10,3,RGB\n200,100,0,6,RGB\n';
const object = (o: Record<string, string>) => ({ Active: '1', WorldPosX: '0', WorldPosY: '0', WorldPosZ: '0', ...o });

const keeping = (fn: () => Promise<void>) => keepingFile(MAP, () => keepingFile(VIEW, () => keepingFile(OTHER_OUTPUTS, fn)));

async function open(page: Page, query = '', view: unknown = {}) {
  putFile(MAP, PIXELS);
  putFile(VIEW, JSON.stringify(view));
  putFile(OTHER_OUTPUTS, '{"channelOutputs": []}');
  await page.goto(`/virtualdisplaywrapper3d.php${query}`);
  await expect.poll(() => page.evaluate(() => (window as any).sceneInitialized === true), { timeout: 30_000 }).toBe(true);
  await streamOpen(page);
  // What the address asks for is applied a moment after the scene is up.
  if (!query.includes('standalone')) {
    await expect.poll(() => page.evaluate(() => (window as any).pixelMaterial.size !== undefined)).toBe(true);
  }
}

// The colour each pixel is drawn in, red, green and blue from 0 to 1.
const colours = (page: Page): Promise<number[][]> => page.evaluate(() => {
  const w = window as any;
  const a = Array.from(w.pixelMesh.instanceColor.array as Float32Array, (v) => Math.round(v * 100) / 100);
  return [0, 1, 2].map((i) => a.slice(i * 3, i * 3 + 3));
});
// Each pixel's place, and the size of the first.
const places = (page: Page): Promise<{ at: number[][]; scale: number }> => page.evaluate(() => {
  const a = (window as any).pixelMesh.instanceMatrix.array as Float32Array;
  return { at: [0, 1, 2].map((i) => Array.from(a.slice(i * 16 + 12, i * 16 + 15), Math.round)), scale: Math.round(a[0] * 100) / 100 };
});
const slide = (page: Page, id: string, value: number) => page.locator(`#${id}`).evaluate((el, v) => {
  (el as HTMLInputElement).value = String(v);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}, value);

const OFF = [0, 0, 0];

test.beforeEach(async ({ page }) => { await fakeStreams(page); });

test('each frame lights its pixels and turns off the rest, and Static Color Test Mode ignores it', async ({ page }) => {
  await keeping(async () => {
    await open(page);
    expect(await colours(page)).toEqual([OFF, OFF, OFF]);
    // Full red, and a dim green the default brightness doubles.
    await sendFrames(page, '/00:0|0F0:2');
    await expect.poll(() => colours(page)).toEqual([[1, 0, 0], OFF, [0, 0.48, 0]]);
    await sendFrames(page, '00/:1;2');
    await expect.poll(() => colours(page)).toEqual([OFF, [0, 0, 1], [0, 0, 1]]);

    await page.locator('#pixelOffsetToggle').click();
    await page.locator('#testModeToggle').check();
    await expect(page.locator('#testModeStatus')).toHaveText('Static color active');
    const red = [[1, 0, 0], [1, 0, 0], [1, 0, 0]];
    expect(await colours(page)).toEqual(red);
    await sendFrames(page, '00/:1');
    // Two frames drawn since: long enough for it to have been used.
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    expect(await colours(page)).toEqual(red);
    await page.locator('#testModeToggle').uncheck();
    await sendFrames(page, '00/:1');
    await expect.poll(() => colours(page)).toEqual([OFF, [0, 0, 1], OFF]);
  });
});

test("the pixels stand where xLights has them, among the 3D view's active objects", async ({ page }) => {
  await keeping(async () => {
    await open(page, '', {
      view_objects: [
        object({ name: 'fpp-tests-grid', DisplayAs: 'Gridlines', WorldPosX: '20' }),
        object({ name: 'fpp-tests-ruler', DisplayAs: 'Ruler', X2: '100' }),
        object({ name: 'fpp-tests-off', DisplayAs: 'Gridlines', Active: '0' }),
      ],
      '2D-settings': { previewWidth: '640', previewHeight: '480', Display2DCenter0: '1' },
    });
    // With 0 at the middle of the preview, the map is half its width short.
    expect((await places(page)).at).toEqual([[420, 200, 10], [620, 50, -10], [520, 100, 0]]);

    const listed = page.locator('#objectsList li');
    await expect(listed).toHaveCount(2);
    await expect(listed.nth(0)).toContainText('fpp-tests-grid');
    await expect(listed.nth(1)).toContainText('fpp-tests-ruler');
    const shown = () => page.evaluate(() => (window as any).loadedObjects.map((o: any) => o && o.object.visible));
    expect(await shown()).toEqual([true, true]);
    await listed.nth(0).locator('button').click();
    await expect(listed.nth(0).locator('button')).toHaveText('✗');
    expect(await shown()).toEqual([false, true]);
  });
});

test.describe('an object file', () => {
  const NAME = 'fpp-tests-tree';
  const ASSET = `/home/fpp/media/virtualdisplay_assets/${NAME}.obj`;
  // The player has neither file until one is uploaded here, and never the materials.
  test.use({ allowFailedRequests: [/^GET \/virtualdisplay_assets\/fpp-tests-tree\.(mtl|obj) 404/] });

  test('that was not uploaded is drawn as a box in its place, and as itself once it is', async ({ page }) => {
    await keeping(() => keepingFile(ASSET, async () => {
      inPlayer('rm', '-f', ASSET);
      const view = { view_objects: [object({ name: NAME, DisplayAs: 'Mesh', ObjFile: `${NAME}.obj`, WorldPosX: '20', WorldPosY: '30' })] };
      const drawn = () => page.evaluate(() => {
        const o = (window as any).loadedObjects[0]?.object;
        return o && { box: o.geometry?.type === 'BoxGeometry', at: o.position.toArray(), meshes: o.children.length };
      });
      await open(page, '', view);
      await expect.poll(drawn, { timeout: 15_000 }).toEqual({ box: true, at: [20, 30, 0], meshes: 0 });

      await page.locator('input.filepond--browser').setInputFiles({ name: `${NAME}.obj`, mimeType: 'application/octet-stream',
        buffer: Buffer.from('o tree\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n') });
      await expect(page.locator('.jGrowl-message', { hasText: `File uploaded successfully: ${NAME}.obj` })).toBeVisible({ timeout: 15_000 });
      await open(page, '', view);
      await expect.poll(drawn, { timeout: 15_000 }).toEqual({ box: false, at: [20, 30, 0], meshes: 1 });
    }));
  });
});

test.describe('saved pixel offsets', () => {
  const MOVED = [[150, 170, 17], [350, 20, -3], [250, 70, 7]];

  // Line the pixels up with the objects and save that, as a user does once.
  async function align(page: Page) {
    await page.locator('#pixelOffsetToggle').click();
    await slide(page, 'pixelXSlider', 50);
    await slide(page, 'pixelYSlider', -30);
    await slide(page, 'pixelZSlider', 7);
    expect((await places(page)).at).toEqual(MOVED);
    const said = page.waitForEvent('dialog').then(async (d) => { const m = d.message(); await d.accept(); return m; });
    await page.getByRole('button', { name: 'Save Offsets' }).click();
    expect(await said).toContain('Pixel offsets saved successfully!');
  }

  test('are there the next time the page is opened, until Reset', async ({ page }) => {
    await keeping(async () => {
      await open(page);
      await align(page);
      await open(page);
      await expect.poll(async () => (await places(page)).at).toEqual(MOVED);
      await expect(page.locator('#pixelXValue')).toHaveText('50');
      await page.locator('#pixelOffsetToggle').click();
      await page.getByRole('button', { name: 'Reset', exact: true }).click();
      expect((await places(page)).at).toEqual([[100, 200, 10], [300, 50, -10], [200, 100, 0]]);
    });
  });

  test('are used by the standalone view too', async ({ page }) => {
    test.fail(true, 'loadPixelOffsets() sets the sliders, which the standalone view has none of, and gives up (www/virtualdisplaybody3d.php)');
    await keeping(async () => {
      await open(page);
      await align(page);
      await open(page, '?standalone=true');
      await expect.poll(async () => (await places(page)).at).toEqual(MOVED);
    });
  });
});

test('the standalone view fills the window, with no controls, and is lit', async ({ page }) => {
  await keeping(async () => {
    await page.setViewportSize({ width: 900, height: 500 });
    await open(page, '?standalone=true');
    const box = await page.locator('#canvas-container canvas').boundingBox();
    expect(box).toEqual({ x: 0, y: 0, width: 900, height: 500 });
    await expect(page.locator('input, button').filter({ visible: true })).toHaveCount(0);
    await sendFrames(page, '/00:1');
    await expect.poll(() => colours(page)).toEqual([OFF, [1, 0, 0], OFF]);
  });
});

test('Copy View URL gives an address that opens the same view', async ({ page }) => {
  await keeping(async () => {
    await open(page, '?cameraX=500&cameraY=300&cameraZ=800&targetX=0&targetY=100&targetZ=0&fov=60');
    await slide(page, 'brightnessSlider', 3);
    await page.getByRole('button', { name: 'Toggle Grid' }).click();
    await page.locator('input[type=button][value*="Copy View URL"]').click();
    await expect(page.locator('#copyFeedback')).toHaveText('URL copied to clipboard!');
    const copied = new URL(await page.evaluate(() => (window as any).getCurrentViewURL()));
    expect(copied.pathname).toBe('/virtualdisplaywrapper3d.php');

    await open(page, copied.search);
    const view = await page.evaluate(() => {
      const w = window as any;
      return { at: w.camera.position.toArray(), to: w.lookAtTarget.toArray(), fov: w.camera.fov, bright: w.brightnessMultiplier, grid: w.gridHelper.visible };
    });
    expect(view).toEqual({ at: [500, 300, 800], to: [0, 100, 0], fov: 60, bright: 3, grid: false });
    await expect.poll(() => page.locator('#brightnessSlider').inputValue()).toBe('3');
  });
});

test('?pixelSize= sets the size of the pixels, as the slider does', async ({ page }) => {
  test.fail(true, 'applyURLParameters() moves the slider but never calls updatePixelSize() (www/virtualdisplaybody3d.php)');
  await keeping(async () => {
    await open(page);
    await slide(page, 'pixelSizeSlider', 6);
    const { scale } = await places(page);
    expect(scale, 'the control: the slider does nothing').toBe(2);
    await open(page, '?pixelSize=6');
    await expect(page.locator('#pixelSizeSlider')).toHaveValue('6');
    expect((await places(page)).scale).toBe(scale);
  });
});

test.describe('the stream', () => {
  // The page looks every 3 s whether its stream is up; that look, on demand.
  const look = (page: Page) => page.evaluate(() => (window as any).fppTestsWatchdog());
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      const real = window.setInterval;
      (window as any).setInterval = (fn: any, ms?: number, ...rest: any[]) => {
        if (/Watchdog/.test(String(fn))) { (window as any).fppTestsWatchdog = fn; return 0; }
        return real(fn, ms, ...rest);
      };
    });
  });

  test('is opened again when it is lost, and closed while the tab is in the background', async ({ page }) => {
    await keeping(async () => {
      await open(page);
      await page.evaluate(() => (window as any).fppTestsStreams.at(-1).close());
      await look(page);
      await streamOpen(page);
      const opened = (await streamStates(page)).length;
      await setTabHidden(page, true);
      expect((await streamStates(page)).at(-1)).toBe(2);
      await setTabHidden(page, false);
      await streamOpen(page);
      expect((await streamStates(page)).length).toBe(opened + 1);
    });
  });

  test('stays closed after Stop 3D Virtual Display', async ({ page }) => {
    test.fail(true, 'stopSSE() leaves no mark that it was asked for, so the watchdog opens the stream again (www/virtualdisplaybody3d.php)');
    await keeping(async () => {
      await open(page);
      await page.getByRole('button', { name: 'Stop 3D Virtual Display' }).click();
      const stopped = await streamStates(page);
      expect(stopped.at(-1), 'the control: Stop closed nothing').toBe(2);
      await look(page);
      expect(await streamStates(page)).toEqual(stopped);
    });
  });

  test('stays closed in a background tab', async ({ page }) => {
    test.fail(true, 'the watchdog does not look at document.hidden (www/virtualdisplaybody3d.php)');
    await keeping(async () => {
      await open(page);
      await setTabHidden(page, true);
      const hidden = await streamStates(page);
      expect(hidden.at(-1), 'the control: the hidden tab kept its stream').toBe(2);
      await look(page);
      expect(await streamStates(page)).toEqual(hidden);
    });
  });
});
